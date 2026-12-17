// Hourly Solana bars strategy for the agent-fun/bars-replay/v1 protocol.
//
// After the hello message, each batch carries the latest bar for every symbol
// and we answer with orders that fill at the next bar's open. The final window
// is only 72 hourly bars with no warm-up, so the bot must act on very little
// history, keep turnover low (fees, slippage and pool impact punish churn),
// and still beat an equal-weight buy-and-hold: near-full exposure when the
// market trends up, mostly cash when it trends down, and within the invested
// part a tilt toward the symbols with the strongest volatility-adjusted
// momentum. Long only, at most 24% of equity in one symbol, drawdown kept
// small by the regime filter and per-position stops.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants (chosen on rolling 72-bar slices of the dev window) --
const REBALANCE_EVERY = 3;      // bars between scheduled rebalances
const DEADBAND = 0.08;          // ignore target-weight changes below 8% of equity
const MAX_WEIGHT = 0.24;        // per-symbol cap, under the 25% harness cap
const SCORE_FLOOR = -0.1;       // symbols scoring below this get no allocation
const SOFTMAX_TEMP = 0.35;      // how sharply scores tilt the allocation
const STOP_LOSS = 0.045;        // exit a position 4.5% below its average cost
const TRAIL_STOP = 0.05;        // exit 5% below the peak close if momentum is gone
const SLIPPAGE_BPS = 250;       // bound on close-to-fill move we will accept
const MIN_ORDER_USD = 50;       // skip dust orders (harness minimum is $1)

// Momentum lookbacks in bars with their weights in the score.
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [2, 0.3],
  [6, 0.35],
  [18, 0.35],
];

interface SymbolState {
  closes: number[];   // close prices as plain numbers, oldest first
  peak: number;       // highest close seen while holding the position
}

const tracked = new Map<string, SymbolState>();

function stateFor(symbol: string): SymbolState {
  let s = tracked.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0 };
    tracked.set(symbol, s);
  }
  return s;
}

/** Log return over the last `bars` bars, using whatever history exists. */
function logReturn(closes: number[], bars: number): number {
  const back = Math.min(bars, closes.length - 1);
  if (back <= 0) return 0;
  return Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - back]!);
}

/** Hourly volatility from the last up-to-12 one-bar returns. */
function hourlyVol(closes: number[]): number {
  if (closes.length < 3) return 0.008;
  const from = Math.max(1, closes.length - 12);
  const rets: number[] = [];
  for (let i = from; i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 2) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(0.003, Math.sqrt(variance));
}

/**
 * Momentum score: volatility-normalised returns over several lookbacks, plus
 * a small term for how far the close sits above its recent average (a cheap
 * trend proxy that works before a slow EMA would have warmed up).
 */
function momentumScore(closes: number[], vol: number): number {
  let score = 0;
  for (const [bars, weight] of LOOKBACKS) {
    const used = Math.min(bars, closes.length - 1);
    if (used > 0) score += (weight * logReturn(closes, bars)) / (vol * Math.sqrt(used));
  }
  const window = closes.slice(-8);
  const average = window.reduce((a, b) => a + b, 0) / window.length;
  score += (0.15 * Math.log(closes[closes.length - 1]! / average)) / vol;
  return score;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Total invested fraction from the market regime: the median symbol's 16-bar
 * return (the cross-section median ignores one meme coin spiking alone) and
 * short-term breadth. Strong uptrend -> ~97% invested; downtrend -> ~15%.
 */
function targetExposure(symbols: string[], barIndex: number): number {
  if (barIndex === 0) return 0.48;
  const marketReturn = median(symbols.map((s) => logReturn(stateFor(s).closes, 16)));
  const breadth =
    symbols.filter((s) => logReturn(stateFor(s).closes, 3) > 0).length / symbols.length;
  let exposure = 0.48 + 0.55 * Math.tanh(marketReturn / 0.012);
  exposure *= 0.75 + 0.5 * breadth;
  return Math.max(0.12, Math.min(0.97, exposure));
}

/** Desired weight per symbol: softmax over scores, divided by volatility. */
function targetWeights(
  symbols: string[],
  scores: Map<string, number>,
  vols: Map<string, number>,
  exposure: number,
): Map<string, number> {
  const raw = new Map<string, number>();
  for (const s of symbols) {
    const score = scores.get(s)!;
    if (score > SCORE_FLOOR) raw.set(s, Math.exp(SOFTMAX_TEMP * score) / vols.get(s)!);
  }
  const targets = new Map<string, number>(symbols.map((s) => [s, 0]));
  if (raw.size === 0) return targets;
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  for (const [s, r] of raw) targets.set(s, Math.min(MAX_WEIGHT, (exposure * r) / total));
  // Hand the weight clipped by the per-symbol cap to symbols with room left.
  let excess = exposure - [...targets.values()].reduce((a, b) => a + b, 0);
  const room = symbols.filter((s) => raw.has(s) && targets.get(s)! < MAX_WEIGHT);
  const roomTotal = room.reduce((a, s) => a + (MAX_WEIGHT - targets.get(s)!), 0);
  if (excess > 0 && roomTotal > 0) {
    for (const s of room) {
      const add = Math.min(MAX_WEIGHT - targets.get(s)!, (excess * (MAX_WEIGHT - targets.get(s)!)) / roomTotal);
      targets.set(s, targets.get(s)! + add);
    }
  }
  return targets;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbols = [...state.symbols.keys()];
    // Record this batch's bar closes and refresh position peaks.
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol)!;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const s = stateFor(bar.symbol);
      s.closes.push(close);
      const held = state.positions.get(bar.symbol);
      if (held !== undefined && held.qty > 0n) s.peak = Math.max(s.peak, close);
      else s.peak = close;
    }
    if (state.warmingUp) return [];

    const barIndex = state.seq - state.warmupBars;
    const equityUsd = Number(state.equity) / 1e6;
    if (equityUsd <= 0) return [];

    const vols = new Map(symbols.map((s) => [s, hourlyVol(stateFor(s).closes)]));
    const scores = new Map(
      symbols.map((s) => [s, momentumScore(stateFor(s).closes, vols.get(s)!)]),
    );
    const targets = targetWeights(symbols, scores, vols, targetExposure(symbols, barIndex));

    // Risk exits override the allocation: a stopped-out symbol targets zero.
    let urgentExit = false;
    for (const s of symbols) {
      const held = state.positions.get(s);
      if (held === undefined || held.qty === 0n) continue;
      const valueUsd = Number(state.value(s, held.qty)) / 1e6;
      const costUsd = Number(held.cost) / 1e6;
      const closes = stateFor(s).closes;
      const close = closes[closes.length - 1]!;
      if (costUsd > 0 && valueUsd < costUsd * (1 - STOP_LOSS)) {
        targets.set(s, 0);
        urgentExit = true;
      } else if (stateFor(s).peak > 0 && close < stateFor(s).peak * (1 - TRAIL_STOP) && scores.get(s)! < 0) {
        targets.set(s, 0);
      }
    }

    // Scheduled rebalances only, unless a stop fired; the deadband below
    // keeps small target drifts from becoming fee-paying orders.
    if (barIndex % REBALANCE_EVERY !== 0 && !urgentExit) return [];

    const orders: OrderInput[] = [];
    const buys: Array<{ symbol: string; usd: number }> = [];
    for (const s of symbols) {
      const held = state.positions.get(s);
      const heldQty = held?.qty ?? 0n;
      const currentUsd = heldQty > 0n ? Number(state.value(s, heldQty)) / 1e6 : 0;
      const currentWeight = currentUsd / equityUsd;
      const diff = targets.get(s)! - currentWeight;
      if (diff < -DEADBAND && heldQty > 0n) {
        // Sell the excess fraction; a zero target exits the position fully.
        const fraction = targets.get(s)! === 0 ? 1 : Math.min(1, -diff / currentWeight);
        const qty = (heldQty * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else if (diff > DEADBAND) {
        buys.push({ symbol: s, usd: diff * equityUsd });
      }
    }

    // A sell's proceeds cannot fund a buy in the same reply, so size buys
    // against cash on hand, largest first, respecting the weight cap room.
    let cashUsd = Number(state.cash) / 1e6;
    buys.sort((a, b) => b.usd - a.usd);
    for (const buy of buys) {
      const roomUsd = Number(state.weightRoom(buy.symbol)) / 1e6;
      const usd = Math.min(buy.usd, cashUsd, roomUsd);
      if (usd < MIN_ORDER_USD) continue;
      // Skip a buy whose pool impact alone would eat the expected edge:
      // thin pools make a full-size order pay far more than the fee.
      const impact = state.impactBps(buy.symbol, BigInt(Math.floor(usd * 1e6)));
      if (impact !== null && impact > 40n) continue;
      cashUsd -= usd;
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: BigInt(Math.floor(usd * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
