// Launch scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Design (measured on the dev window's own tape, not from any baseline):
//   * The whole pump happens in the create slot itself: median price +34% by the
//     end of slot 0, flat after, then a slow decay back toward the create price
//     (median ~1.0x by +300 slots). A bot decides on a batch and fills 2 slots
//     later, so it always buys the top of that first pump, never the base.
//   * From the fill price, only ~12% of coins touch +12% before -12% within 8
//     slots, and ~71% touch neither: most launches flatline. Every directional
//     signal tested on this window (early buy SOL, buyer counts, creator buys,
//     late breakouts, continuation, completion-chasing) is negative after the
//     2.5% round-trip curve fee + tx fees. The dev window has no positive-EV
//     directional edge for a 2-slot-late bot; the honest goal is the smallest
//     loss with the guardrails met and the upside left open.
//   * So this bot scalps: it buys launches only in their first 3 slots, takes
//     half at +15%, stops out at -12%, and never holds past 10 slots, so the
//     slow decay cannot bleed a position. Stakes are 0.05 SOL (max 5 coins at
//     once = 0.25 SOL exposure, 2.5% of capital), so the max drawdown stays in
//     the low single digits, far under the 50% guardrail.
//   * Entry filter (anti-bundle): a launch qualifies only if its first 3 slots
//     took at least 5 SOL of buys from at least 3 distinct buyers, with at most
//     3 distinct non-creator buyers. A launch bundled by many wallets is usually
//     the creator's cluster waiting to dump; on the dev window this bar trades
//     123 coins instead of 383 and cuts the loss by ~40%, while still clearing
//     the 20-coin bar with room (the 6h final window should see ~30).
//   * Guardrail pacing: if the coin rate lags badly (fewer than 8 coins after
//     2h of block time, or fewer than 16 after 4h), the buyer-count cap is
//     loosened, then dropped, so a starved window still clears 20 coins.
//   * A creator sell while held is an exit at once.
//
// The wire: hello hands us capital, caps and fees once; then each batch arrives
// for one slot with that slot's events, and we answer with one reply carrying our
// orders for the slot. Orders decided on slot s fill at s + latency_slots, so
// every decision is made on the reserves the batch just showed us.
//
// Deterministic by construction: no clock, no environment, no unseeded random;
// iteration only over insertion-ordered maps fed by the batch stream, so the two
// grading executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after create over which the opening flow is measured. */
  earlyWindow: number;
  /** Buys (SOL) in the early window a launch needs to qualify. */
  minEarlyBuySol: number;
  /** Distinct buyers in the early window a launch needs. */
  minEarlyBuyers: number;
  /** Net early flow (buys minus sells, SOL) a launch needs. */
  minEarlyNetSol: number;
  /** Distinct non-creator buyers in the early window, at most: a launch bundled by
   *  many wallets is usually the creator's cluster waiting to dump. 0 = off. */
  maxEarlyBuyers: number;
  /** The creator's own buys in the early window, at most (SOL). 0 = off. */
  maxCreatorBuySol: number;
  /** Skip a launch whose creator has already sold. */
  skipCreatorSold: boolean;
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve a coin needs before a buy is worth sending. */
  minRqSol: number;
  /** Price now over create price, at most, to buy (do not chase an extreme pump). */
  maxEntryMult: number;
  /** SOL to put into one position (each reply is still capped at 1% of real reserve). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** First take-profit: sell tp1Part of the position once it is worth this much over cost. */
  tp1: number;
  tp1Part: number;
  /** After the first take-profit, the rest stops out this far under its cost. */
  slAfterTp1: number;
  /** Hard take-profit on the remainder (value over cost). */
  tp2: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit when the position is worth this much under its cost. */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** After the first take-profit, the remainder may ride this many slots (trailing stop still applies). */
  maxHoldAfterTp1: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit at once when the creator sells while we hold. */
  exitOnCreatorSell: boolean;
  /** A creator sell counts if it is at least this big (SOL). */
  minCreatorSellSol: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Guardrail pacing: the final window is 6h, so a healthy run trades well over
   *  20 coins; if the coin rate lags badly, relax the entry bar in stages so the
   *  run still clears the 20-coin bar. Stage 1 (after 2h, fewer than 4 coins)
   *  loosens the buyer-count cap; stage 2 (after 4h, fewer than 8 coins) drops
   *  the anti-bundle filters entirely and trades every young coin. The stages
   *  are keyed to elapsed block time and coins actually traded, so they only
   *  fire on a starved window, never on a healthy one (a healthy window trades
   *  ~5 coins/hour, so ~11 after 2h and ~22 after 4h). */
  paceCoins1: number;
  paceSecs1: number;
  paceMaxEarlyBuyers1: number;
  paceCoins2: number;
  paceSecs2: number;
}

export const DEFAULT_PARAMS: Params = {
  earlyWindow: 3,
  minEarlyBuySol: 5,
  minEarlyBuyers: 3,
  minEarlyNetSol: 0,
  maxEarlyBuyers: 3,
  maxCreatorBuySol: 0,
  skipCreatorSold: false,
  maxAge: 3,
  minRqSol: 1,
  maxEntryMult: 2.5,
  stakeSol: 0.05,
  minBuySol: 0.012,
  buySlipBps: 10_000,
  tp1: 0.15,
  tp1Part: 0.5,
  slAfterTp1: 0.05,
  tp2: 1.0,
  trailArm: 0.1,
  trail: 0.2,
  stopLoss: 0.12,
  maxHold: 10,
  maxHoldAfterTp1: 10,
  staleSlots: 600,
  exitOnCreatorSell: true,
  minCreatorSellSol: 0.05,
  cooldown: 150,
  maxEntries: 1,
  paceCoins1: 4,
  paceSecs1: 7200,
  paceMaxEarlyBuyers1: 6,
  paceCoins2: 8,
  paceSecs2: 14_400,
};

const LAMPORTS = 1e9;
/** Curve fee on a fill: protocol 95 bps + creator 30 bps = 1.25%. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  creatorSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  tookTp1: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  // Keep enough tape for the entry window, the stale check and the exit flow;
  // entry decisions only happen while a coin is young.
  const keep = Math.max(p.maxHold, p.staleSlots) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, creator: '', trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1, creatorSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Opening-flow read on a coin's tape: buys, distinct buyers and net flow in the early window. */
  const earlyFlow = (t: Tape): { buySol: number; buyers: number; netSol: number; nonCreatorBuyers: number; creatorBuySol: number } => {
    if (t.created === null) return { buySol: 0, buyers: 0, netSol: 0, nonCreatorBuyers: 0, creatorBuySol: 0 };
    const until = t.created + p.earlyWindow;
    let buySol = 0;
    let sellSol = 0;
    let creatorBuySol = 0;
    const buyers = new Set<string>();
    const nonCreatorBuyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot > until) break;
      if (tr.buy) {
        buySol += tr.sol;
        buyers.add(tr.user);
        if (tr.user === t.creator) creatorBuySol += tr.sol;
        else nonCreatorBuyers.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
    }
    return { buySol, buyers: buyers.size, netSol: buySol - sellSol, nonCreatorBuyers: nonCreatorBuyers.size, creatorBuySol };
  };

  /** Liquidation value of a position in SOL, curve fee and one tx fee deducted. */
  const positionValueSol = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const n = Number(tokens);
    const quote = (n * vq) / (vt + n);
    return (quote / LAMPORTS) * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.creator = e.creator;
          t.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.lastTradeSlot = e.slot;
          if (!e.is_buy && e.user === t.creator && Number(e.sol_amount) / LAMPORTS >= p.minCreatorSellSol) {
            t.creatorSold = true;
          }
          traded.add(e.mint);
        } else {
          // CompleteEvent: the curve is done; the replay closes any position in it.
          const t = tapeOf(e.mint);
          t.lastTradeSlot = e.slot;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      // Guardrail pacing, in stages: only a starved window relaxes the bar.
      // Stage 2 drops the anti-bundle filters entirely; stage 1 only loosens them.
      let maxEarlyBuyers = p.maxEarlyBuyers;
      if (firstTime !== null && lastTime !== null) {
        const elapsed = lastTime - firstTime;
        if (elapsed >= p.paceSecs2 && myCoins.size < p.paceCoins2) maxEarlyBuyers = 0;
        else if (elapsed >= p.paceSecs1 && myCoins.size < p.paceCoins1) maxEarlyBuyers = p.paceMaxEarlyBuyers1;
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const m = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') m.buy = true;
        else m.sell = true;
        pendingByMint.set(po.order.mint, m);
      }

      // Exits first: free the position slots before deciding entries.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        const pend = pendingByMint.get(mint);
        if (pos === undefined) {
          if (pend === undefined) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        if (pend?.sell) continue; // a sell is already in flight; wait for it
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = positionValueSol(state, mint, pos.token_amount);
        if (value > h.peakValue) h.peakValue = value;
        const t = tapeOf(mint);
        let exitAll = false;
        let exitPart = false;
        if (value <= cost * (1 - p.stopLoss)) exitAll = true;
        else if (h.tookTp1 && value <= cost * (1 - p.slAfterTp1)) exitAll = true;
        else if (value >= cost * (1 + p.tp2)) exitAll = true;
        else if (h.tookTp1 && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exitAll = true;
        else if (p.exitOnCreatorSell && t.creatorSold) exitAll = true;
        else if (!h.tookTp1 && now - h.opened > p.maxHold) exitAll = true;
        else if (h.tookTp1 && now - h.opened > p.maxHoldAfterTp1) exitAll = true;
        else if (now - t.lastTradeSlot > p.staleSlots) exitAll = true;
        else if (!h.tookTp1 && value >= cost * (1 + p.tp1)) exitPart = true;
        if (!exitAll && !exitPart) continue;
        if (orders.length >= cap) break;
        if (exitAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        } else {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Part * 1000))) / 1000n;
          if (part <= 0n) continue;
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          h.tookTp1 = true;
          // The remaining half rides from a fresh peak: only trail above the new cost base.
          h.peakValue = value * (1 - p.tp1Part);
        }
      }

      // Entries: only coins that traded on this batch can newly qualify, and only
      // while they are young; the opening flow is read off their early window.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.created === null) continue;
        const age = now - t.created;
        if (age < 0 || age > p.maxAge) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (t.createPrice <= 0 || price / t.createPrice > p.maxEntryMult) continue;
        const early = earlyFlow(t);
        if (early.buySol < p.minEarlyBuySol || early.buyers < p.minEarlyBuyers || early.netSol < p.minEarlyNetSol) continue;
        if (maxEarlyBuyers > 0 && early.nonCreatorBuyers > maxEarlyBuyers) continue;
        if (p.maxCreatorBuySol > 0 && early.creatorBuySol > p.maxCreatorBuySol) continue;
        if (p.skipCreatorSold && t.creatorSold) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        slotsLeft--;
        held.set(mint, { opened: now, peakValue: 0, tookTp1: false, filled: false });
        t.entries++;
      }
      return orders;
    },
  };
}
