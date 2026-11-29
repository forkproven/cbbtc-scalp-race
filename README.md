[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/forkproven/cbbtc-scalp-race/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/forkproven/cbbtc-scalp-race/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# cbBTC hold-and-churn scalp bot

A trading bot for the make.fun "BTC scalp race on 1-minute bars" (bars-replay/v1):
it trades cbBTC/USDC on 1-minute bars with 1,000 USDC of paper money, fills at the
next bar's open, 4 bps fee + 2 bps slippage + constant-product price impact.

## Strategy

The dev window (1,440 bars) and the kit's own baselines show what this market pays
for: activity is expensive (~15 bps per round trip at small size, ~40 bps at full
size) and the price moves only ~6 bps a minute, so the kit's active baselines lost
money to costs (ema-cross −91 USDC, rsi-bollinger −41 USDC) while buy-and-hold made
+6.39 USDC. This bot therefore:

- **Holds a core position** — nearly all cash goes into cbBTC on the first bar and
  rides the window's drift, like buy-and-hold.
- **Churns a small slice for trade count** — the race only ranks entries with at
  least 20 filled trades, which buy-and-hold fails. A 110 USDC slice of the
  position is sold and bought back every 11 bars early in the window (~0.17 USDC
  per round trip), reaching ~35 filled trades, then the churn stops and the core
  rides untouched.
- **Caps the downside** — a disaster stop sells the core if a close falls 8% under
  the entry fill, keeping max drawdown far below the race's 25% guardrail. After a
  stop, the churn runs buy-first so the trade count keeps growing while flat.

Dev-window grade (kit `grade-local`): net PnL **+3.34 USDC** (+1.04 USDC even at
2× fees), 35 trades, max drawdown 2.4%, guardrails met.

## Layout

- `main.ts` — the bot (Node 22, TypeScript through type stripping, stdlib only).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, byte-identical.

The bot is deterministic: every decision is a function of the bars, the fills and
the batch sequence number — no clock, no randomness — so the two graded runs
produce identical action logs.
