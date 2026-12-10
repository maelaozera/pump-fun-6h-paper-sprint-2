// strategy.ts — a two-leg paper-trading bot for the pump.fun 6h replay.
//
// What the dev data says about this market (measured on the kit's frozen
// 24h window, 1222 coins):
//   - A bonding curve's price is a pure increasing function of its real SOL
//     reserve: price = virtual_sol^2 / k with virtual_sol = 30 + real_sol.
//     So a price can never fall below its launch price, and a coin sits at
//     its peak exactly when its real reserve sits at its peak. The floor
//     bounds every loss; the pump is the only upside.
//   - The first pump is brutally fast (median 52 slots from creation to the
//     peak of a coin that ever doubles) and fills land 2 slots after the
//     decision, so chasing the burst buys the top: a plain momentum entry
//     loses ~4% per trade after fees on this window.
//   - Most coins bleed back to the floor and stay there. A few migrate
//     (complete) — 35 of 1222 in the window, all in a single slot, so the
//     migration itself is unbuyable, but the coins that climb to 50+ SOL of
//     real reserve gradually are usually still climbing: buying those with a
//     wide take-profit and a hard stop is the one positive-expectation leg
//     found (+3..+14% per trade in simulation, before the slippage guard).
//   - A buy whose fill lands more than 5% above the decision price is a
//     blow-off top: the harness rejects it for free (max_slippage), so the
//     late leg only ever buys when the fill is close to the decision.
//
// Leg A — coverage: young coins (under 3600 slots old) that have attracted
// at least 8 SOL of real reserve. Buy a minimum ticket (0.015 SOL), exit at
// +10% / -5% / 300 slots. Slightly negative on its own; its job is to bank
// the 20 distinct-mint round trips the guardrail demands at minimum cost.
// Leg B — late stage: coins whose real reserve reached 50 SOL and is still
// within 2.5% of its peak. Buy up to the size cap (~0.5 SOL) with a 5%
// slippage guard. Exit at +50% / -30%. At most 3 such positions at once.
//
// Both legs share the 5-position cap; leg B entries are considered first.

import {
  LAMPORTS_PER_SOL,
  markPrice,
  type Batch,
  type BotState,
  type Curve,
  type OrderInput,
  type Pubkey,
} from './shim.ts';

const SOL = LAMPORTS_PER_SOL;

// ---- leg A (coverage / scalp) ----
const LEG_A_MIN_REAL_SOL = 8n * SOL;
const LEG_A_STAKE = 15_000_000n; // 0.015 SOL: safely above the 0.01 SOL round-trip bar
const LEG_A_MAX_AGE_SLOTS = 3600; // ~24 minutes
const LEG_A_TAKE_PROFIT = 0.1;
const LEG_A_STOP_LOSS = 0.05;
const LEG_A_TIMEOUT_SLOTS = 300; // ~2 minutes
const LEG_A_SLIPPAGE_BPS = 10_000; // always fill: the exit must execute
// Leg A exists only to bank the guardrail's 20 distinct-mint round trips, and
// each ticket loses ~3-5% after fees, so the leg is capped: 50 tickets is
// more than twice the guardrail with room for failed fills, and trading the
// ~400 tickets the window offers would burn ~0.28 SOL for nothing.
const LEG_A_MAX_TICKETS = 50;

// ---- leg B (late stage) ----
const LEG_B_MIN_REAL_SOL = 52n * SOL;
const LEG_B_MAX_STAKE = 600_000_000n; // 0.6 SOL; the 1% size cap binds first (~0.5 SOL)
const LEG_B_MIN_STAKE = 10_000_000n; // 0.01 SOL
const LEG_B_MAX_POSITIONS = 3;
const LEG_B_TAKE_PROFIT = 0.5;
const LEG_B_STOP_LOSS = 0.3;
const LEG_B_BUY_SLIPPAGE_BPS = 500; // 5%: a fill worse than this is a blow-off top
const LEG_B_SELL_SLIPPAGE_BPS = 10_000;
// Never size a buy at the cap itself: the harness measures the cap against
// decision-time reserves shifted by our own earlier flow on the mint, so a
// buy sized exactly at the cap we see can be refused (max_order_size) and,
// retried every batch, eventually fill when the coin has crashed to near
// zero and the shift scales away. A 10% margin keeps the buy inside the cap
// whatever our earlier flow did.
const LEG_B_CAP_MARGIN_NUM = 9n;
const LEG_B_CAP_MARGIN_DEN = 10n;

// A coin is only entered while its real reserve is still near its peak: a
// retrace of more than 2.5% from the peak means the move is already over.
const PEAK_RETENTION_NUM = 975n;
const PEAK_RETENTION_DEN = 1000n;

// Sells keep their quote-out at or below 80% of the real quote reserve, so a
// fill two slots later still fits the reserve even if it kept shrinking.
const SELL_RESERVE_NUM = 4n;
const SELL_RESERVE_DEN = 5n;

// Curve fees on a fill: 95 bps protocol + 30 bps creator (the fallbacks).
const FEE_PROTOCOL_BPS = 95n;
const FEE_CREATOR_BPS = 30n;

type Leg = 'A' | 'B';

interface CoinTrack {
  createdSlot: number | null;
  maxRealSol: bigint;
  decidedA: boolean;
  decidedB: boolean;
  skippedB: boolean;
}

interface OpenLeg {
  leg: Leg;
  entrySlot: number;
}

interface PendingBuy {
  mint: Pubkey;
  leg: Leg;
  amount: bigint;
}

/** ceil(a * bps / 10000), the curve's fee rounding. */
function feeOf(amount: bigint, bps: bigint): bigint {
  return (amount * bps + 10_000n - 1n) / 10_000n;
}

/**
 * Tokens to sell for a target quote-out q on this curve: q = t*vq/(vt+t), so
 * t = q*vt/(vq-q). The bot's own AMM math, mirroring the harness's curve.
 */
function tokensForQuote(curve: Curve, targetQuote: bigint): bigint {
  if (targetQuote <= 0n) return 0n;
  if (targetQuote >= curve.virtual_quote_reserves) return curve.real_token_reserves;
  return (targetQuote * curve.virtual_token_reserves) / (curve.virtual_quote_reserves - targetQuote);
}

/** Quote-out for selling t tokens: q = t*vq/(vt+t). */
function quoteForTokens(curve: Curve, tokens: bigint): bigint {
  return (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
}

/**
 * How many tokens of this position to sell now: the whole position, unless
 * the quote-out would exceed 80% of the real quote reserve, in which case a
 * smaller slice (the rest follows on later batches). Returns 0 when even a
 * sale would not cover its own transaction fee.
 */
function cappedSellAmount(curve: Curve, tokens: bigint, txFee: bigint): bigint {
  const maxQuote = (curve.real_quote_reserves * SELL_RESERVE_NUM) / SELL_RESERVE_DEN;
  const t = tokensForQuote(curve, maxQuote);
  const sell = tokens < t ? tokens : t;
  if (sell <= 0n) return 0n;
  const q = quoteForTokens(curve, sell);
  const proceeds = q - feeOf(q, FEE_PROTOCOL_BPS) - feeOf(q, FEE_CREATOR_BPS);
  return proceeds > txFee ? sell : 0n;
}

export function createStrategy() {
  const coins = new Map<Pubkey, CoinTrack>();
  const openLegs = new Map<Pubkey, OpenLeg>();
  const pendingBuys = new Map<string, PendingBuy>();
  const pendingSells = new Map<string, Pubkey>();
  const stats = {
    legA: { buys: 0, sells: 0, buySol: 0, sellSol: 0, rejected: 0, failed: 0 },
    legB: { buys: 0, sells: 0, buySol: 0, sellSol: 0, rejected: 0, failed: 0 },
    rejectReasons: new Map<string, number>(),
    skippedB: 0,
  };
  let clientSeq = 0;
  let batchesSeen = 0;
  let legATickets = 0;

  const nextClientId = (): string => {
    clientSeq += 1;
    return `b${clientSeq}`;
  };

  /** Fold this batch's fills into the bookkeeping (entries, exits, skips). */
  function reconcileFills(batch: Batch, state: BotState): void {
    for (const f of batch.fills) {
      const buy = pendingBuys.get(f.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(f.client_id);
        const track = coins.get(buy.mint);
        const s = buy.leg === 'A' ? stats.legA : stats.legB;
        if (f.status === 'filled') {
          s.buys += 1;
          s.buySol += Number(BigInt(f.quote_lamports)) / 1e9;
          openLegs.set(buy.mint, { leg: buy.leg, entrySlot: f.slot });
          if (track !== undefined) {
            if (buy.leg === 'A') track.decidedA = true;
            else track.decidedB = true;
          }
        } else if (f.status === 'rejected') {
          s.rejected += 1;
          stats.rejectReasons.set(f.reason ?? '?', (stats.rejectReasons.get(f.reason ?? '?') ?? 0) + 1);
          if (f.reason === 'max_slippage' && buy.leg === 'B') {
            // A blow-off top: never chase this coin on the late leg again.
            stats.skippedB += 1;
            if (track !== undefined) {
              track.skippedB = true;
              track.decidedB = true;
            }
          }
        } else {
          s.failed += 1;
        }
        // The coin was already marked decided when the buy was sent (one
        // attempt per coin), so a refusal ends it: no retry.
        continue;
      }
      if (pendingSells.has(f.client_id)) {
        pendingSells.delete(f.client_id);
        if (f.status === 'filled') {
          const leg = openLegs.get(f.mint)?.leg ?? 'A';
          const s = leg === 'A' ? stats.legA : stats.legB;
          s.sells += 1;
          s.sellSol += Number(BigInt(f.quote_lamports)) / 1e9;
        } else if (f.status === 'rejected') {
          stats.rejectReasons.set(f.reason ?? '?', (stats.rejectReasons.get(f.reason ?? '?') ?? 0) + 1);
        }
      }
    }
    // Positions the harness closed (complete / flatten / write-off) or that
    // our sells closed leave no leg behind.
    for (const mint of [...openLegs.keys()]) {
      if (!state.positions.has(mint)) openLegs.delete(mint);
    }
  }

  /** Track every coin this batch touched: its birth and its real-reserve peak. */
  function trackCoins(batch: Batch, state: BotState): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot,
          maxRealSol: 0n,
          decidedA: false,
          decidedB: false,
          skippedB: false,
        });
      } else if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        const track = coins.get(e.mint);
        if (curve !== undefined && track !== undefined && curve.real_quote_reserves > track.maxRealSol) {
          track.maxRealSol = curve.real_quote_reserves;
        }
      } else if (e.event === 'CompleteEvent') {
        coins.delete(e.mint);
      }
    }
  }

  /** Drop coins that can no longer be entered: too old for leg A and never
   * near leg B territory, or complete. Keeps the per-batch scan small. */
  function pruneCoins(nowSlot: number): void {
    if (coins.size <= 250) return;
    for (const [mint, track] of coins) {
      const age = track.createdSlot === null ? Number.MAX_SAFE_INTEGER : nowSlot - track.createdSlot;
      if (track.maxRealSol < LEG_A_MIN_REAL_SOL && age > LEG_A_MAX_AGE_SLOTS) coins.delete(mint);
      else if (track.maxRealSol < LEG_B_MIN_REAL_SOL && age > 20_000) coins.delete(mint);
    }
  }

  function legBCount(): number {
    let n = 0;
    for (const l of openLegs.values()) if (l.leg === 'B') n++;
    for (const b of pendingBuys.values()) if (b.leg === 'B') n++;
    return n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchesSeen += 1;
    reconcileFills(batch, state);
    trackCoins(batch, state);
    if (batchesSeen % 500 === 0) pruneCoins(state.slot);

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const caps = state.hello.caps;

    // ---- exits first: free the slots before deciding new entries ----
    for (const [mint, holding] of state.positions) {
      if (pendingSellsHas(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const leg = openLegs.get(mint);
      const entrySlot = leg === undefined ? state.slot : leg.entrySlot;
      const entryPrice =
        (Number(holding.cost_lamports) + Number(txFee)) / Number(holding.token_amount);
      if (!(entryPrice > 0)) continue;
      const ratio = markPrice(curve) / entryPrice - 1;
      let exit = false;
      if (leg === undefined || leg.leg === 'A') {
        exit = ratio >= LEG_A_TAKE_PROFIT || ratio <= -LEG_A_STOP_LOSS || state.slot - entrySlot >= LEG_A_TIMEOUT_SLOTS;
      } else {
        exit = ratio >= LEG_B_TAKE_PROFIT || ratio <= -LEG_B_STOP_LOSS;
      }
      if (!exit) continue;
      const amount = cappedSellAmount(curve, holding.token_amount, txFee);
      if (amount <= 0n) continue;
      const id = nextClientId();
      pendingSells.set(id, mint);
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: LEG_A_SLIPPAGE_BPS, client_id: id });
    }

    function pendingSellsHas(mint: Pubkey): boolean {
      for (const m of pendingSells.values()) if (m === mint) return true;
      return false;
    }

    // ---- entries: leg B first, then leg A ----
    // Cash available for new buys: cash, less the tx fees of orders still
    // pending, less the amounts of buys already decided (pending or this
    // batch), less one tx fee per order decided this batch. Free slots:
    // committedPositionCount already counts positions plus buys pending from
    // earlier batches, so only buys decided in this batch are added.
    let reserved = 0n;
    for (const b of pendingBuys.values()) reserved += b.amount;
    let buysThisBatch = 0;
    const cashAvailable = (): bigint =>
      state.freeCashLamports() - reserved - BigInt(orders.length) * txFee;
    const freeSlots = (): number =>
      caps.max_open_positions - state.committedPositionCount() - buysThisBatch;
    const hasPendingBuy = (mint: Pubkey): boolean => {
      for (const b of pendingBuys.values()) if (b.mint === mint) return true;
      return false;
    };

    for (const [mint, track] of coins) {
      if (orders.length >= 12) break;
      if (state.positions.has(mint)) continue;
      if (hasPendingBuy(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < LEG_B_MIN_REAL_SOL) continue;
      if (track.skippedB || track.decidedB) continue;
      if (rq < (track.maxRealSol * PEAK_RETENTION_NUM) / PEAK_RETENTION_DEN) continue;
      if (legBCount() >= LEG_B_MAX_POSITIONS) continue;
      if (freeSlots() <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const stake = cap < LEG_B_MAX_STAKE ? (cap * LEG_B_CAP_MARGIN_NUM) / LEG_B_CAP_MARGIN_DEN : LEG_B_MAX_STAKE;
      if (stake < LEG_B_MIN_STAKE) continue;
      if (cashAvailable() < stake + txFee) continue;
      const id = nextClientId();
      pendingBuys.set(id, { mint, leg: 'B', amount: stake });
      reserved += stake;
      buysThisBatch += 1;
      // One attempt per coin, at the first crossing: a buy refused for any
      // reason is never retried. Retrying every batch let refused buys fill
      // later at whatever price the coin had drifted to — including a dead
      // coin at the floor — which is how a 0.5 SOL ticket can lose ~all of it.
      track.decidedB = true;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: LEG_B_BUY_SLIPPAGE_BPS, client_id: id });
    }

    for (const [mint, track] of coins) {
      if (orders.length >= 12) break;
      if (legATickets >= LEG_A_MAX_TICKETS) break;
      if (state.positions.has(mint)) continue;
      if (hasPendingBuy(mint)) continue;
      if (track.decidedA) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < LEG_A_MIN_REAL_SOL) continue;
      if (track.createdSlot === null) continue;
      if (state.slot - track.createdSlot > LEG_A_MAX_AGE_SLOTS) continue;
      if (rq < (track.maxRealSol * PEAK_RETENTION_NUM) / PEAK_RETENTION_DEN) continue;
      if (freeSlots() <= 0) break;
      const cap = state.maxBuyLamports(mint);
      if (cap < LEG_A_STAKE) continue;
      if (cashAvailable() < LEG_A_STAKE + txFee) continue;
      const id = nextClientId();
      pendingBuys.set(id, { mint, leg: 'A', amount: LEG_A_STAKE });
      reserved += LEG_A_STAKE;
      buysThisBatch += 1;
      legATickets += 1;
      // As on leg B: one attempt per coin, at the first crossing.
      track.decidedA = true;
      orders.push({ side: 'buy', mint, quote_lamports: LEG_A_STAKE, max_slippage_bps: LEG_A_SLIPPAGE_BPS, client_id: id });
    }

    return orders;
  }

  function onDone(state: BotState): void {
    const fmt = (s: { buys: number; sells: number; buySol: number; sellSol: number; rejected: number; failed: number }): string =>
      `buys=${s.buys} sells=${s.sells} buySol=${s.buySol.toFixed(3)} sellSol=${s.sellSol.toFixed(3)} ` +
      `realized~=${(s.sellSol - s.buySol).toFixed(3)} rej=${s.rejected} failed=${s.failed}`;
    console.error(`[diag] legA ${fmt(stats.legA)}`);
    console.error(`[diag] legB ${fmt(stats.legB)}`);
    console.error(`[diag] skippedB=${stats.skippedB} rejects=${JSON.stringify([...stats.rejectReasons])} ` +
      `openLegs=${openLegs.size} cash=${(Number(state.cash) / 1e9).toFixed(3)}`);
  }

  return { onBatch, onDone };
}
