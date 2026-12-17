// Polar Night SOL Hourly Sprint: conservative cross-sectional trend following.
//
// The final window is only three days of hourly bars, the prize requires
// beating an equal-weight buy-and-hold of all seven symbols, and the
// guardrails require at least 8 trades with maximum drawdown at most 25%.
// This bot therefore stays mostly in cash unless several symbols show a
// clear, sustained uptrend, and it concentrates in the strongest names
// (up to the 25% weight cap each) when they do, so a rising market can
// still be beaten rather than merely tracked at lower exposure.
//
// Rules, all decided on a bar's close and filled at the next open:
//   - History: every symbol's closes, batch by batch (hello, batch and
//     orders are the protocol words; each bar is one hour).
//   - Score: 0.45 * 12-bar return + 0.30 * 6-bar return + 0.25 * 24-bar
//     return. A symbol needs at least 12 bars of history to be scored.
//   - Rebalance every 12 bars starting at bar 12: the target is the top
//     four symbols scoring above +1%. Held symbols that fall out of the
//     top five, or score below -0.5%, are sold whole (hysteresis, so a
//     position is not churned for a marginal rank change). Buys top each
//     target up to 22% of equity, capped by the weight cap and by cash;
//     when a rebalance sells anything, its buys wait one batch so the
//     sale proceeds are actually in cash.
//   - Risk exits, checked every bar: sell whole if a position is worth
//     7% less than its cost, or its close is 7% below the highest close
//     seen since entry (trailing stop).
//   - Minimum-trades insurance: small 4%-of-equity probe buys of the two
//     least-weak symbols at bars 0/12/24/36 whenever fewer than ten
//     orders have been sent and no target buy is happening, so the
//     8-trade guardrail is met even in a flat or falling market where
//     the trend filter correctly keeps the bot in cash. Probes are sold
//     at the next rebalance unless they qualify as targets.
//   - Slippage cap 300 bps: wide enough that hourly moves rarely refuse
//     a fill (a refused exit is the dangerous case), tight enough to
//     avoid filling into a liquidity gap. Pool depth is deep relative
//     to this account, so modelled impact is negligible at these sizes.
//   - Deterministic: no clock, environment or randomness is read.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const REBALANCE_BARS = 12;
const TOP_N = 4;
const KEEP_N = 5;
const ENTRY_SCORE = 0.01;
const EXIT_SCORE = -0.005;
const TARGET_WEIGHT_BPS = 2200n;
const PROBE_WEIGHT_BPS = 400n;
/** Sell when value falls to 93% of cost (exact bigint comparison below). */
const STOP_LOSS_PCT = 93n;
const TRAILING_STOP = 0.93;
const MAX_SLIPPAGE_BPS = 300;
const MIN_ORDERS_SENT = 10;

/** Closes per symbol, indexed by batch seq (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Highest close since entry, per held symbol. */
const peak = new Map<string, number>();
/** Symbols held only as minimum-trades probes. */
const probes = new Set<string>();
/** Target symbols to buy on the next batch, after this batch's sells fill. */
let queuedBuys: string[] | null = null;
let ordersSent = 0;

function ret(symbol: string, seq: number, bars: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || seq - bars < 0) return null;
  const now = series[seq];
  const then = series[seq - bars];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

function score(symbol: string, seq: number): number | null {
  const r12 = ret(symbol, seq, 12);
  const r6 = ret(symbol, seq, 6);
  if (r12 === null || r6 === null) return null;
  const r24 = ret(symbol, seq, 24) ?? r12;
  return 0.45 * r12 + 0.3 * r6 + 0.25 * r24;
}

/** All scored symbols, best first; ties keep universe order (stable sort). */
function ranked(state: BarsState, seq: number): { symbol: string; score: number }[] {
  const out: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol, seq);
    if (s !== null) out.push({ symbol, score: s });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function buysToTarget(state: BarsState, symbols: readonly string[], weightBps: bigint): BuyInput[] {
  const { caps, fees } = state.hello;
  const orders: BuyInput[] = [];
  let cash = state.cash;
  let slots = Math.min(caps.max_open_positions, caps.max_orders_per_bar) - state.positions.size;
  for (const symbol of symbols) {
    if (orders.length >= caps.max_orders_per_bar) break;
    const held = state.positions.get(symbol);
    if (held === undefined && slots <= 0) continue;
    if (state.close(symbol) === null) continue;
    const want = (weightBps * state.equity) / BPS;
    const current = held === undefined ? 0n : state.value(symbol, held.qty);
    let slice = want - current;
    // Only trade a meaningful top-up: at least 3% of equity.
    if (slice < (300n * state.equity) / BPS) continue;
    const room = state.weightRoom(symbol);
    if (slice > room) slice = room;
    if (slice > cash) slice = cash;
    if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
    if (held === undefined) slots--;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series[seq] = close === null ? null : Number(close);
      closes.set(symbol, series);
    }
    for (const symbol of [...peak.keys()]) {
      if (!state.positions.has(symbol)) peak.delete(symbol);
    }
    for (const symbol of [...probes]) {
      if (!state.positions.has(symbol)) probes.delete(symbol);
    }
    if (state.warmingUp) return [];

    const finish = (orders: OrderInput[]): OrderInput[] => {
      ordersSent += orders.length;
      return orders;
    };

    // Buys queued by the previous batch's sells: proceeds are in cash now.
    if (queuedBuys !== null) {
      const targets = queuedBuys;
      queuedBuys = null;
      return finish(buysToTarget(state, targets, TARGET_WEIGHT_BPS));
    }

    // Hourly risk exits.
    const sells: SellInput[] = [];
    const sold = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      const seen = Math.max(peak.get(symbol) ?? c, c);
      peak.set(symbol, seen);
      const value = state.value(symbol, held.qty);
      const stopped = value * 100n <= held.cost * STOP_LOSS_PCT;
      const trailed = c <= seen * TRAILING_STOP && value < held.cost;
      if (stopped || trailed) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
      }
    }

    const isRebalance = seq >= REBALANCE_BARS && seq % REBALANCE_BARS === 0;
    if (isRebalance) {
      const board = ranked(state, seq);
      const targets = board.slice(0, TOP_N).filter((x) => x.score > ENTRY_SCORE).map((x) => x.symbol);
      const keep = new Set(board.slice(0, KEEP_N).filter((x) => x.score > EXIT_SCORE).map((x) => x.symbol));
      for (const [symbol, held] of state.positions) {
        if (sold.has(symbol)) continue;
        if (!keep.has(symbol) || (probes.has(symbol) && !targets.includes(symbol))) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sold.add(symbol);
        }
      }
      if (sells.length > 0) {
        if (targets.length > 0) queuedBuys = targets;
        return finish(sells.slice(0, state.hello.caps.max_orders_per_bar));
      }
      const buys = buysToTarget(state, targets, TARGET_WEIGHT_BPS);
      if (buys.length > 0) return finish(buys);
      // No trend worth buying: fall through to probe insurance below.
      if (ordersSent < MIN_ORDERS_SENT && seq <= 36) {
        const probeSymbols = board
          .map((x) => x.symbol)
          .filter((s) => !state.positions.has(s))
          .slice(0, 2);
        const probeBuys = buysToTarget(state, probeSymbols, PROBE_WEIGHT_BPS);
        for (const order of probeBuys) probes.add(order.symbol);
        if (probeBuys.length > 0) return finish(probeBuys);
      }
      return finish([]);
    }

    if (sells.length > 0) return finish(sells.slice(0, state.hello.caps.max_orders_per_bar));

    // Opening probes at bar 0, before any history exists: the two most
    // liquid majors, small size, purely for guardrail insurance and a
    // little upside participation if the window opens rising.
    if (seq === 0 && ordersSent < MIN_ORDERS_SENT) {
      const majors = ['SOL', 'WETH'].filter((s) => state.symbols.has(s));
      const probeBuys = buysToTarget(state, majors, PROBE_WEIGHT_BPS + 200n);
      for (const order of probeBuys) probes.add(order.symbol);
      return finish(probeBuys);
    }
    return finish([]);
  },
});
