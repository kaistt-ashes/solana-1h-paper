// SPDX-License-Identifier: MIT
// solana-1h-paper: a deterministic paper-trading bot for make.fun's solana-bars-1h
// template (agent-fun/bars-replay/v1, hourly bars, long only, no leverage).
//
// Strategy: diversified start, then slow cross-sectional momentum rotation.
// The scored window is 72 hourly bars with no warm-up history, so the bot must
// participate from the first bar yet still have time to learn which assets are
// actually trending. It therefore works in three gears:
//
//   1. Entry (first tradable bar, no history yet): buy an equal slice of every
//      priced symbol, 70% of equity in total, keeping a 30% cash reserve.
//      This tracks the equal-weight universe (the buy-and-hold baseline) while
//      history accumulates, without being fully exposed to an opening dump.
//      If the harness does send warm-up bars, history is built from them and
//      the first tradable bar goes straight to the scored target below.
//   2. Rotation (every 12 tradable bars: 12, 24, 36, 48, 60): score each
//      symbol by blended log-return momentum (12h and 24h, renormalised over
//      whichever lookbacks exist) minus half its trailing 12h hourly
//      volatility, so calm trends beat noisy ones. Hold only the top 4 with a
//      positive score; everything else is sold in full. Total exposure adapts
//      to market breadth: the more symbols trend up and the stronger the
//      median score, the closer to fully invested (up to 98% of equity);
//      when nothing trends up the bot sits in cash. Per-asset target is
//      exposure / 4, capped by the harness weight cap. A 4%-of-equity
//      no-trade band suppresses churn: small target/current gaps are left
//      alone (full exits and fresh entries are exempt). Buys in the
//      rebalance reply are funded only by cash already on hand (a sell's
//      proceeds never fund a same-reply buy); any shortfall is topped up on
//      the next bar once the proceeds have landed. No new buys are decided
//      after tradable bar 60, so the last stretch is hold/exit only.
//   3. Risk exits (checked every bar, between rotations): a position worth
//      8% or more under its cost is sold in full (hard stop), and a position
//      that once stood 6%+ over cost and has since fallen 6% from that peak
//      value is sold too (trailing stop, lets winners run but banks them
//      before a round trip). A stopped symbol is excluded from the next
//      rotation target, so the bot does not immediately buy back what it
//      just cut. Stops use a wide slippage cap so they actually fill.
//
// Costs are the reason rotation is slow: each round trip pays the fee and
// modelled slippage twice, so rebalancing more often than every 12 bars
// mostly pays to whipsaw. Orders carry a 600 bps slippage cap (wide enough
// to fill through a normal hourly gap, tight enough to refuse a blow-off),
// are clipped to cash, the weight cap and the minimum notional from hello,
// and never exceed the per-bar order cap.
//
// Determinism: no clock, no environment, no Math.random. All decisions are
// pure functions of the bars and account the harness sends; score ties break
// by symbol name. The same input therefore yields byte-identical replies.
//
// Layout: the grader runs `node /bot/main.ts`; vendor/makefun-bars.ts is the
// kit's bars-replay/v1 shim, copied unchanged.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Fraction of equity deployed in the opening equal-weight basket. */
const INITIAL_EXPOSURE = 0.7;
/** Bars between momentum rotations. */
const REBALANCE_EVERY = 12;
/** Most symbols held after a rotation. */
const TOP_N = 4;
/** Last tradable bar on which a rotation may decide buys (72-bar window). */
const LAST_BUY_BAR = 60;
/** No-trade band, as a fraction of equity, for resizing an existing position. */
const BAND = 0.04;
/** Slippage cap for ordinary orders, bps from the decision close. */
const MAX_SLIPPAGE_BPS = 600;
/** Slippage cap for stop exits: they must fill. */
const STOP_SLIPPAGE_BPS = 10_000;
/** Hard stop: sell when position value falls to this fraction of cost. */
const HARD_STOP = 0.92;
/** Trailing stop arms once value reaches this multiple of cost... */
const TRAIL_ARM = 1.06;
/** ...and fires when value falls to this fraction of its peak. */
const TRAIL_DROP = 0.94;

/** Close history per symbol (raw integer closes as floats; ratios only). */
const closes = new Map<string, number[]>();
/** Peak value/cost ratio seen per held symbol, for the trailing stop. */
const peakRatio = new Map<string, number>();
/** Symbol -> tradable bar until which it is excluded after a stop exit. */
const cooldownUntil = new Map<string, number>();
/** Target weights to top up on the next bar with landed sell proceeds. */
let pendingTarget: Map<string, number> | null = null;
/** Filled trades observed so far (guardrail awareness / forced rotation). */
let filledTrades = 0;
let started = false;

function recordHistory(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const c = state.close(symbol);
    const arr = closes.get(symbol) ?? [];
    // A missing bar repeats the last close so lookbacks stay bar-aligned.
    arr.push(c === null ? (arr[arr.length - 1] ?? Number.NaN) : Number(c));
    closes.set(symbol, arr);
  }
}

/** Momentum score per symbol, or null when there is not enough history. */
function scores(state: BarsState): Map<string, number> | null {
  const out = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol) ?? [];
    const now = h[h.length - 1];
    if (now === undefined || !Number.isFinite(now) || now <= 0) continue;
    let weighted = 0;
    let weightSum = 0;
    for (const [lookback, weight] of [[12, 0.5], [24, 0.5]] as const) {
      const then = h[h.length - 1 - lookback];
      if (then !== undefined && Number.isFinite(then) && then > 0) {
        weighted += weight * Math.log(now / then);
        weightSum += weight;
      }
    }
    if (weightSum === 0) continue;
    // Trailing hourly volatility over the last 12 returns.
    const rets: number[] = [];
    for (let i = Math.max(1, h.length - 12); i < h.length; i++) {
      const a = h[i - 1]!;
      const b = h[i]!;
      if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) rets.push(Math.log(b / a));
    }
    let vol = 0;
    if (rets.length > 2) {
      const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
      vol = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length);
    }
    out.set(symbol, weighted / weightSum - 0.5 * vol);
  }
  return out.size > 0 ? out : null;
}

/** Scored target weights (fraction of equity) for a rotation, or null. */
function rotationTarget(state: BarsState, tradableBar: number): Map<string, number> | null {
  const sc = scores(state);
  if (sc === null) return null;
  const ranked = [...sc.entries()].sort((a, b) =>
    b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1,
  );
  const breadth = ranked.filter(([, s]) => s > 0).length / ranked.length;
  const sortedScores = ranked.map(([, s]) => s).sort((a, b) => a - b);
  const median = sortedScores[Math.floor(sortedScores.length / 2)] ?? 0;
  const exposure = Math.min(0.98, Math.max(0.35, 0.65 + 0.4 * breadth + 2 * median));
  const chosen = ranked
    .filter(([symbol, s]) => s > 0 && (cooldownUntil.get(symbol) ?? -1) <= tradableBar)
    .slice(0, TOP_N)
    .map(([symbol]) => symbol);
  const target = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) target.set(symbol, 0);
  if (chosen.length > 0) {
    const each = Math.min(state.hello.caps.max_weight_bps / 10_000, exposure / TOP_N);
    for (const symbol of chosen) target.set(symbol, each);
  }
  return target;
}

/**
 * Orders moving the portfolio toward target weights. Sells first, then buys
 * funded by cash on hand only. With `buysOnly`, only the buy leg is sent
 * (the next-bar top-up). Returns the orders and whether buys were clipped
 * by cash, i.e. a top-up is worthwhile.
 */
function ordersToward(
  state: BarsState,
  target: Map<string, number>,
  opts: { buysOnly?: boolean; applyBand?: boolean } = {},
): { orders: OrderInput[]; clipped: boolean } {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  let clipped = false;
  if (equity <= 0) return { orders, clipped };

  if (!opts.buysOnly) {
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const want = (target.get(symbol) ?? 0) * equity;
      const have = Number(state.value(symbol, pos.qty));
      if (have <= want) continue;
      if (opts.applyBand && want > 0 && have - want < BAND * equity) continue;
      if (want <= 0) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else {
        // Partial trim: sell the excess fraction of the position.
        const excessQty = (pos.qty * BigInt(Math.floor(((have - want) / have) * 1_000_000))) / 1_000_000n;
        if (excessQty > 0n && state.value(symbol, excessQty) >= minNotional) {
          orders.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
  }

  let cashLeft = state.cash;
  const buys: { symbol: string; amount: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const want = (target.get(symbol) ?? 0) * equity;
    if (want <= 0 || state.close(symbol) === null) continue;
    const pos = state.positions.get(symbol);
    const have = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const gap = want - have;
    if (gap <= 0) continue;
    if (opts.applyBand && have > 0 && gap < BAND * equity) continue;
    let amount = BigInt(Math.floor(gap));
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount >= minNotional) buys.push({ symbol, amount });
  }
  // Fund buys pro-rata from cash on hand; sell proceeds land next bar.
  // The scaling decision uses the cash snapshot from before any buy is
  // booked, not the shrinking remainder.
  const cashOnHand = cashLeft;
  const totalBuy = buys.reduce((s, b) => s + b.amount, 0n);
  if (totalBuy > cashOnHand) clipped = true;
  for (const b of buys) {
    let amount = b.amount;
    if (totalBuy > cashOnHand && totalBuy > 0n) amount = (b.amount * cashOnHand) / totalBuy;
    if (amount >= minNotional && amount <= cashLeft) {
      orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amount;
    } else if (b.amount >= minNotional) {
      clipped = true;
    }
  }
  return { orders: orders.slice(0, caps.max_orders_per_bar), clipped };
}

/** Stop exits for held positions; also refreshes trailing-stop peaks. */
function stopOrders(state: BarsState, tradableBar: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.cost <= 0n || pos.qty <= 0n) continue;
    const value = state.value(symbol, pos.qty);
    if (value <= 0n) continue;
    const ratio = Number(value) / Number(pos.cost);
    const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
    peakRatio.set(symbol, peak);
    const hardStop = ratio <= HARD_STOP;
    const trailStop = peak >= TRAIL_ARM && ratio <= TRAIL_DROP * peak;
    if (hardStop || trailStop) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: STOP_SLIPPAGE_BPS });
      cooldownUntil.set(symbol, tradableBar + REBALANCE_EVERY);
      peakRatio.delete(symbol);
      if (pendingTarget) pendingTarget.set(symbol, 0);
    }
  }
  // Forget peaks of positions no longer held.
  for (const symbol of [...peakRatio.keys()]) {
    if (!state.positions.has(symbol)) peakRatio.delete(symbol);
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordHistory(state);
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const tradableBar = batch.seq - state.warmupBars;

    // Risk exits first; they pre-empt any rotation this bar.
    const stops = stopOrders(state, tradableBar);
    if (stops.length > 0) return stops.slice(0, state.hello.caps.max_orders_per_bar);

    if (!started) {
      started = true;
      // With warm-up history the scored target is already available.
      const scored = rotationTarget(state, tradableBar);
      if (scored !== null) {
        const { orders, clipped } = ordersToward(state, scored);
        pendingTarget = clipped ? scored : null;
        return orders;
      }
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) {
        started = false;
        return [];
      }
      const target = new Map<string, number>();
      const each = Math.min(state.hello.caps.max_weight_bps / 10_000, INITIAL_EXPOSURE / priced.length);
      for (const symbol of priced) target.set(symbol, each);
      const { orders, clipped } = ordersToward(state, target);
      pendingTarget = clipped ? target : null;
      return orders;
    }

    // Next-bar top-up of a cash-clipped rotation, using landed proceeds.
    if (pendingTarget !== null && tradableBar <= LAST_BUY_BAR + 1) {
      const target = pendingTarget;
      pendingTarget = null;
      const { orders } = ordersToward(state, target, { buysOnly: true, applyBand: true });
      if (orders.length > 0) return orders;
    } else {
      pendingTarget = null;
    }

    if (tradableBar > 0 && tradableBar % REBALANCE_EVERY === 0 && tradableBar <= LAST_BUY_BAR) {
      const target = rotationTarget(state, tradableBar);
      if (target !== null) {
        // Guardrail insurance: rotations normally produce well over 8 filled
        // trades (opening basket plus full exits). If fills were somehow
        // scarce, drop the band so this rotation definitely trades.
        const applyBand = filledTrades >= 8;
        const { orders, clipped } = ordersToward(state, target, { applyBand });
        pendingTarget = clipped ? target : null;
        return orders;
      }
    }
    return [];
  },
});

// BPS is re-exported by the shim for weight maths; referenced here so the
// import list documents the units the caps above are expressed in.
void BPS;
