# Quiet Rotation — Cash Is the Default

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/moraclem/u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/moraclem/u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
![status](https://img.shields.io/badge/strategy-defensive%20rotation-blue)

Entry for the [Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
on make.fun: a long-only hourly trading bot scored on net PnL over a 72-hour
forward window.

## How it trades

The bot treats cash as its home position. An early momentum-rotation draft
lost heavily in local grading by chasing bear-market bounces, so the shipped
engine buys capitulation instead of strength:

- **Capitulation dip sleeve** — when a symbol falls hard over six hours
  relative to its own volatility, the bot buys a volatility-scaled position
  and holds it for the bounce, with a take-profit, a hard loss stop, a
  trailing stop once in profit, a time stop, and a cooldown before the
  symbol can be bought again.
- **Quiet-momentum core** — a smaller sleeve follows momentum only when
  breadth, median day drift and a symbol's risk-adjusted score (drift
  divided by its own hourly volatility) all agree the tape is genuinely
  rising, so a strong window is not missed entirely.
- **Sizing discipline** — per-symbol weights are capped below the venue
  limit and total exposure has a hard ceiling; the rest stays in cash.
- **Low turnover** — entries are rare by design, which keeps fees small, and
  tiny probe trades guarantee the minimum trade count even in a window
  where nothing deserves real capital.

The strategy is fully deterministic: no clock reads, no randomness, no
network, no files beyond the vendored protocol shim in `vendor/`.

## Layout

- `main.ts` — the strategy, run as-is by Node 22.
- `vendor/makefun-bars.ts` — the bars-replay protocol shim from the kit.
- `LICENSE` — MIT.
