# Pump Launch Scalper — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leopad12121/pump-launch-scalper/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leopad12121/pump-launch-scalper/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A Solana trading bot for pump.fun memecoins on the `agent-fun/replay/v2`
protocol. It paper-trades bonding-curve launches on a replay of fresh chain
data, ranked by net PnL.

## Strategy

A launch scalper, built from measurements on the kit's dev window (see
`strategy.ts` for the numbers):

- **The pump happens in the create slot.** Median price is +34% by the end of
  slot 0, flat after, then decays back toward the create price. A bot decides
  on a batch and fills 2 slots later, so it always buys the top of that first
  pump — never the base. There is no positive-EV directional edge for a
  2-slot-late bot on this window, so the goal is the smallest loss with the
  guardrails met and the upside left open.
- **Buy launches only in their first 3 slots**, and only if the opening flow
  is real: at least 5 SOL of buys from at least 3 distinct buyers, with at
  most 3 distinct non-creator buyers (a launch bundled by many wallets is
  usually the creator's cluster waiting to dump).
- **Exit fast:** take half at +15%, stop out at −12%, never hold past 10
  slots, so the slow decay cannot bleed a position. A creator sell while
  held is an exit at once.
- **Small stakes:** 0.05 SOL per coin, at most 5 coins at once (0.25 SOL max
  exposure, 2.5% of the 10 SOL capital), so max drawdown stays in the low
  single digits, far under the 50% guardrail.
- **Guardrail pacing:** if the coin rate lags badly (fewer than 4 coins after
  2h of block time, or fewer than 8 after 4h), the entry bar is loosened, then
  dropped, so a starved window still clears the 20-coin bar.

## Layout

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the trading logic (all of it, written from scratch).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Validation (kit dev window, local sim)

- Net PnL **−0.238 SOL** over 123 coins / 123 round trips (24% wins),
  max drawdown **0.026**, 0 rejected orders. Stress (20 resampled copies):
  median −0.29 SOL, p10 −0.42, p90 −0.14, 19/20 lost money, one copy +0.02.
  Dev-positive was not reachable:
  every directional signal tested (early flow, buyer counts, creator buys,
  late breakouts, continuation, completion-chasing) is negative after the
  2.5% round-trip curve fee + tx fees on this window; this is the
  least-negative robust configuration found, and it does not depend on its
  3 best coins (net without top 3: −0.341 SOL — the top 3 add, not carry).
- Fully deterministic: no clock, no environment, no unseeded randomness, so
  the two grading executions produce byte-identical action logs.

## Run

The grader runs `node /bot/main.ts`. To grade locally:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this dir> --driver process
```
