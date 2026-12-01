// Early-flow sniper for the Six-Hour Pump.fun Paper Trading Sprint
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy lives
// in strategy.ts and the SDK shim is vendored at vendor/makefun-bot.ts.
//
// How it trades: the hello message hands us 10 SOL of capital, caps (5 open
// positions, 1% of a curve's real SOL reserve per buy batch, 16 orders per
// batch) and a 2-slot latency. Each batch arrives for one slot with that slot's
// TradeEvent / CreateEvent / CompleteEvent flow, and we answer with one reply
// carrying our orders for the slot. We buy launches whose first slots show
// strong, broad buy flow (lots of SOL from many distinct buyers), take half
// at +25%, trail the rest, stop out at -12%, and never hold past a few hundred
// slots. Fully deterministic: fixed rules over the batch stream, no clock,
// no unseeded randomness, so the two grading executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
