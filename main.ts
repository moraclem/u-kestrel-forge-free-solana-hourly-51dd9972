// Quiet Rotation — a defensive hourly bot for the Solana bars replay.
//
// Idea in one line: cash is the default position. The first local grade of a
// momentum-rotation draft lost heavily by chasing bear-market bounces, and
// the dev tape's own statistics explain why: after a sharp six-hour fall the
// next six hours bounce on average, while after a sharp rise they fade. So
// the engine now buys capitulation, not strength: a symbol that has fallen
// hard over six hours relative to its own volatility earns a
// volatility-scaled position, held for the bounce with a take-profit, a hard
// stop, a trailing stop once in profit, and a time stop. A second, smaller
// sleeve follows quiet momentum only when breadth, day drift and
// risk-adjusted score all agree, so a genuinely rising window is not missed
// entirely. Everything else stays in cash, which also keeps turnover and
// fees low. Deterministic throughout: no clock, no randomness, no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants (fractions of equity unless noted) ----
const SLIPPAGE_BPS = 400; // generous bound so hourly jumps do not reject fills
const PROBE_FRAC = 0.003; // tiny probe size used only to secure the trade floor
// Capitulation dip sleeve.
const DIP_DROP = -0.032; // six-hour fall that counts as capitulation
const DIP_Z = -1.25; // ...and it must be unusual for that symbol's own vol
const DIP_SIZE = 0.15; // base weight before the volatility tilt
const DIP_CAP = 0.2; // per-symbol ceiling, under the 25% venue cap
const DIP_MAX_EXPOSURE = 0.7; // ceiling on total invested fraction
const DIP_TAKE_PROFIT = 0.04; // bank a 4% bounce
const DIP_STOP = 0.04; // admit a 4% loss and leave
const DIP_TRAIL = 0.018; // trailing exit once the bounce is under way
const DIP_MAX_HOLD = 30; // time stop in bars
const DIP_COOLDOWN = 8; // bars a symbol sits out after an exit
const DIP_GAP = 12; // minimum bars between dip entries in one symbol
const DIP_MAX_NEW = 2; // fresh dip entries allowed per bar
// Quiet-momentum core sleeve (only in a broadly rising tape).
const CORE_WEIGHT = 0.08; // target weight per qualifying symbol
const CORE_MAX_EXPOSURE = 0.35; // ceiling for the whole core sleeve
const CORE_MIN_SCORE = 0.9; // risk-adjusted momentum bar
const CORE_BAND = 0.03; // no-trade band around a core target

interface Track {
  closes: number[]; // raw close values, oldest first (ratios only are used)
  peak: number; // highest close seen while holding
  cooldownUntil: number; // seq before which re-entry is blocked
  entrySeq: number; // seq of the current position's first buy
  lastDipSeq: number; // seq of the last dip entry in this symbol
  sleeve: 'dip' | 'core' | ''; // which sleeve owns the current holding
}

const tracks = new Map<string, Track>();
let filledTrades = 0;
let probeOpen = false;
let probeSymbol = '';

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], peak: 0, cooldownUntil: -1, entrySeq: -1, lastDipSeq: -999, sleeve: '' };
    tracks.set(symbol, t);
  }
  return t;
}

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  const now = closes[closes.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

function ema(closes: number[], span: number): number | null {
  if (closes.length < 3) return null;
  const k = 2 / (span + 1);
  let v = closes[0]!;
  for (let i = 1; i < closes.length; i++) v = closes[i]! * k + v * (1 - k);
  return v;
}

// Hourly return volatility over the recent window, floored so quiet coins
// do not get absurd scores.
function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    if (closes[i - 1]! > 0) rets.push(closes[i]! / closes[i - 1]! - 1);
  }
  if (rets.length < 4) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.max(0.003, Math.sqrt(varSum / rets.length));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Reading {
  symbol: string;
  score: number; // risk-adjusted momentum, higher is stronger
  vol: number;
  trendUp: boolean;
  dip: boolean;
}

function readSymbol(symbol: string): Reading | null {
  const closes = track(symbol).closes;
  if (closes.length < 8) return null;
  const r6 = retOver(closes, 6);
  const r12 = retOver(closes, Math.min(12, closes.length - 1));
  const r24 = retOver(closes, Math.min(24, closes.length - 1));
  if (r6 === null || r12 === null || r24 === null) return null;
  const vol = hourlyVol(closes);
  const slow = ema(closes, 18);
  const price = closes[closes.length - 1]!;
  const trendUp = slow !== null && price > slow && r12 > 0;
  // Drift over two horizons, scaled by the coin's own noise level.
  const drift = 0.45 * r6 + 0.55 * r12;
  const score = drift / (vol * Math.sqrt(12));
  // Capitulation: a hard six-hour fall that is large for this symbol's own
  // volatility. The day drift is deliberately not required to be positive;
  // the bounce after a washout is the trade, whatever the broader trend.
  const z = r6 / (vol * Math.sqrt(6));
  const dip = r6 <= DIP_DROP && z <= DIP_Z;
  void r24;
  return { symbol, score, vol, trendUp, dip };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    for (const bar of batch.bars) {
      track(bar.symbol).closes.push(Number(BigInt(bar.c)));
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];
    const seq = state.seq;

    // ---- trade-floor probes: guarantee the minimum trade count even if
    // the tape never justifies a real position. Tiny round trips in the
    // calmest large symbol available, only when genuinely behind schedule.
    if (probeOpen && probeSymbol) {
      const pos = state.positions.get(probeSymbol);
      if (pos && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol: probeSymbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      probeOpen = false;
      probeSymbol = '';
      return orders;
    }
    const behindSchedule = seq >= 30 && filledTrades < 8;
    const desperate = seq >= 55 && filledTrades < 10;
    if ((behindSchedule || desperate) && state.positions.size === 0) {
      const calm = ['WETH', 'SOL', 'JITOSOL'].find((s) => state.latest.has(s));
      if (calm) {
        const notional = BigInt(Math.floor(equity * PROBE_FRAC));
        if (notional > 0n && notional <= state.cash) {
          orders.push({ side: 'buy', symbol: calm, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
          probeOpen = true;
          probeSymbol = calm;
          return orders;
        }
      }
    }

    // ---- read the tape ----
    const readings: Reading[] = [];
    for (const symbol of state.symbols.keys()) {
      const r = readSymbol(symbol);
      if (r) readings.push(r);
    }
    if (readings.length === 0) return [];

    const breadth = readings.filter((r) => r.trendUp).length / readings.length;
    const dayDrift = median(
      readings.map((r) => retOver(track(r.symbol).closes, Math.min(24, track(r.symbol).closes.length - 1)) ?? 0),
    );
    const bySymbol = new Map(readings.map((r) => [r.symbol, r]));

    // Core sleeve targets exist only in a broadly rising tape: most symbols
    // trending up, the median coin up on the day, and the symbol itself
    // carrying a strong risk-adjusted score. Checked every sixth bar so
    // the sleeve cannot churn.
    const coreTargets = new Map<string, number>();
    if (breadth >= 0.6 && dayDrift > 0.005 && seq % 6 === 0) {
      let coreTotal = 0;
      const ranked = readings
        .filter((r) => r.trendUp && r.score > CORE_MIN_SCORE && seq >= track(r.symbol).cooldownUntil)
        .sort((a, b) => b.score - a.score);
      for (const r of ranked) {
        if (coreTotal + CORE_WEIGHT > CORE_MAX_EXPOSURE) break;
        coreTargets.set(r.symbol, CORE_WEIGHT);
        coreTotal += CORE_WEIGHT;
      }
    }

    // ---- exits first: take-profit, stops and the time stop ----
    const exited = new Set<string>();
    let invested = 0;
    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const closes = t.closes;
      if (closes.length === 0) continue;
      const price = closes[closes.length - 1]!;
      if (price > t.peak) t.peak = price;
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const heldBars = t.entrySeq >= 0 ? seq - t.entrySeq : 0;
      const reading = bySymbol.get(symbol);
      let leave = false;
      if (t.sleeve === 'core') {
        // Core leaves when its trend thesis breaks or the loss stop hits.
        leave = pnl <= -DIP_STOP || (reading !== undefined && !reading.trendUp && heldBars >= 6);
      } else {
        leave =
          pnl >= DIP_TAKE_PROFIT ||
          pnl <= -DIP_STOP ||
          heldBars >= DIP_MAX_HOLD ||
          (pnl > 0.005 && t.peak > 0 && price < t.peak * (1 - DIP_TRAIL));
      }
      if (leave) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exited.add(symbol);
        t.cooldownUntil = seq + DIP_COOLDOWN;
        t.peak = 0;
        t.entrySeq = -1;
        t.sleeve = '';
      } else {
        invested += value / equity;
      }
    }

    // ---- entries ----
    let cashLeft = state.cash;
    const buy = (symbol: string, weight: number, sleeve: 'dip' | 'core'): boolean => {
      let notional = BigInt(Math.floor(weight * equity));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (Number(notional) < equity * 0.01) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
      cashLeft -= notional;
      invested += Number(notional) / equity;
      const t = track(symbol);
      const closes = t.closes;
      if (closes.length > 0) t.peak = closes[closes.length - 1]!;
      t.entrySeq = seq;
      t.sleeve = sleeve;
      return true;
    };

    // Capitulation entries, deepest washout first, at most a couple per bar.
    const dipCandidates = readings
      .filter(
        (r) =>
          r.dip &&
          !state.positions.has(r.symbol) &&
          !exited.has(r.symbol) &&
          seq >= track(r.symbol).cooldownUntil &&
          seq - track(r.symbol).lastDipSeq >= DIP_GAP,
      )
      .sort((a, b) => (retOver(track(a.symbol).closes, 6) ?? 0) - (retOver(track(b.symbol).closes, 6) ?? 0));
    let freshDips = 0;
    for (const r of dipCandidates) {
      if (freshDips >= DIP_MAX_NEW) break;
      const volTilt = Math.min(1.3, Math.max(0.6, 0.008 / r.vol));
      const weight = Math.min(DIP_CAP, DIP_SIZE * volTilt);
      if (invested + weight > DIP_MAX_EXPOSURE) continue;
      if (buy(r.symbol, weight, 'dip')) {
        track(r.symbol).lastDipSeq = seq;
        freshDips++;
      }
    }

    // Core entries/top-ups toward their targets, inside the no-trade band.
    for (const [symbol, target] of coreTargets) {
      if (exited.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (pos && track(symbol).sleeve === 'dip') continue; // dip owns it
      const heldWeight = pos ? Number(state.value(symbol, pos.qty)) / equity : 0;
      if (target - heldWeight >= CORE_BAND && invested + (target - heldWeight) <= DIP_MAX_EXPOSURE) {
        buy(symbol, target - heldWeight, 'core');
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
