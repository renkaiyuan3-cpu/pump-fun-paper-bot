// Burst sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins bleed out, so the only edge is catching a genuine
// launch burst early and getting out fast. A curve becomes a candidate only while
// it is still fresh (shortly after its CreateEvent) and its first trades already
// show a crowd: several distinct buyers, real SOL flowing in, and the price
// already up double digits from creation. Candidates are ranked by net SOL
// inflow since creation, so when a position slot frees the strongest burst gets
// it instead of whichever coin happened to trade in that batch. One fixed-size
// buy per coin, no adding, no chasing: the position is then managed by a
// take-profit, a stop-loss, a trailing stop once it is up, a short maximum hold
// and a flow-fade exit. A curve that completes is closed by the replay at its
// final reserves.
//
// Everything here is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream, and candidates are sorted by
// an explicit total order (score, then first-signal slot, then mint).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after creation inside which a burst entry is allowed. */
  burstWindow: number;
  /** Buy trades since creation needed for a burst. */
  minBurstBuys: number;
  /** Distinct buying wallets since creation needed for a burst. */
  minBurstBuyers: number;
  /** Net SOL (buys minus sells) since creation needed for a burst. */
  minBurstNetSol: number;
  /** Price now over creation price, minus 1, needed for a burst. */
  minBurstUp: number;
  /** Largest single wallet's share of the burst's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL in the single buy of a position. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when close value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit when value falls this far below its peak. */
  trailDrop: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held. */
  maxHoldSlots: number;
  /** Fade window in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Most positions open at once. */
  maxPositions: number;
}

export const DEFAULT_PARAMS: Params = {
  burstWindow: 180,
  minBurstBuys: 6,
  minBurstBuyers: 4,
  minBurstNetSol: 0.8,
  minBurstUp: 0.12,
  maxBuyerShare: 0.5,
  minRqSol: 8,
  maxRqSol: 50,
  stakeSol: 0.15,
  minBuySol: 0.05,
  buySlipBps: 1500,
  takeProfit: 0.15,
  stopLoss: 0.02,
  trailDrop: 0.22,
  trailArm: 0.12,
  maxHoldSlots: 900,
  fadeWindow: 50,
  fadeNetSol: 0.3,
  maxPositions: 5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface BurstTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  createPrice: number;
  trades: BurstTrade[];
  entered: boolean;
  /** Slot the burst signal first held, or -1. */
  signaledAt: number;
  /** Net SOL inflow since creation the last time the signal was checked. */
  netInflow: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Mints whose burst signal held at least once and have not been entered. */
  const candidates = new Map<Pubkey, Tape>();

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, trades: [], entered: false, signaledAt: -1, netInflow: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Burst signal on a fresh curve's tape at slot `now`; also refreshes netInflow. */
  const burstSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < 10 || age > p.burstWindow) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.createPrice <= 0) return false;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    t.netInflow = buySol - sellSol;
    if (buys < p.minBurstBuys || byUser.size < p.minBurstBuyers) return false;
    if (t.netInflow < p.minBurstNetSol) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.createPrice =
            Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      // Prune old trades: only the burst window and the fade window are ever read.
      const keep = Math.max(p.burstWindow, p.fadeWindow) + 5;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHoldSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Refresh the candidate set from coins that traded this batch.
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          candidates.delete(mint);
          continue;
        }
        const t = tapes.get(mint)!;
        if (t.entered || held.has(mint)) {
          candidates.delete(mint);
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (burstSignal(t, now, rqSol)) {
          if (t.signaledAt < 0) t.signaledAt = now;
          candidates.set(mint, t);
        }
      }
      // Drop candidates that aged out or completed.
      for (const [mint, t] of candidates) {
        const curve = state.curves.get(mint);
        if (
          t.created === null ||
          now - t.created > p.burstWindow ||
          curve === undefined ||
          curve.complete
        ) {
          candidates.delete(mint);
        }
      }

      // Entries: strongest bursts first, while a position slot is free.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(
        p.maxPositions - held.size,
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      );
      const ranked = [...candidates.entries()].sort((a, b) => {
        if (b[1].netInflow !== a[1].netInflow) return b[1].netInflow - a[1].netInflow;
        if (a[1].signaledAt !== b[1].signaledAt) return a[1].signaledAt - b[1].signaledAt;
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      });
      for (const [mint, t] of ranked) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          candidates.delete(mint);
          continue;
        }
        if (pendingByMint.has(mint) || held.has(mint) || t.entered) {
          candidates.delete(mint);
          continue;
        }
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        // Re-validate at buy time: still up from creation, still inside the size band.
        if (t.createPrice <= 0 || price < t.createPrice * (1 + p.minBurstUp)) continue;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        t.entered = true;
        candidates.delete(mint);
        held.set(mint, { opened: now, peakValue: 0, lastValue: 0, exiting: false });
        slotsLeft--;
      }
      return orders;
    },
  };
}
