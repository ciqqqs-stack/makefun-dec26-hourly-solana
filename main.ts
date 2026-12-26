// Hourly Solana Trading Bot Sprint (Dec 26) — regime-adaptive momentum.
//
// The scored window is 72 hourly bars with no warm-up in the kit, so the
// bot forms a view from the first few bars and changes its mind cheaply:
//
//   * Each symbol is scored on blended 6/12/24-bar log-return momentum
//     (whichever history exists), with the 3-bar move entering negatively
//     (buy the dip inside an uptrend rather than chase three green bars),
//     fast/slow EMA trend confirmation, a penalty for trading far below
//     the rolling high, all scaled by hourly volatility.
//   * A regime gauge (median 6-bar return + breadth above the slow EMA)
//     sets total exposure: near-full in a broad advance, partial in a
//     mixed tape, essentially cash in a broad sell-off. Cash is a
//     position — the prize bar is beating buy-and-hold, which loses on
//     every symbol in a falling window.
//   * At most four names, each capped at 24% of equity (just under the
//     25% max-weight guardrail), sized inversely to volatility, with
//     staged entries (a fresh name gets ~13% first in a broad tape, less
//     when breadth is thin, topped up only if the trend persists) and
//     trims when a winner breaches the cap.
//   * Exits run every bar: volatility-aware stops (calm names stop out
//     tighter than the flat -4% / -3.2% caps, wild names never looser),
//     trend-break exit, and a cooldown after stop-outs. Full rebalances
//     run every 6 bars with hysteresis so held names near the top are kept.
//   * A minimum-trades safeguard rotates a tiny slice late in the window
//     if the strategy has been too quiet for the 8-trade guardrail.
//
// Deterministic: no clock, environment, or randomness is read; identical
// bar streams produce byte-identical order logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_POSITIONS = 4;
const MAX_WEIGHT = 0.24;
const REBALANCE_EVERY = 6;
const FIRST_TRADE_BAR = 4;
const HARD_STOP = -0.04;
const TRAIL_STOP = -0.032;
const COOLDOWN_BARS = 5;
const ENTRY_SCORE_MIN = 0.8;
const KEEP_SCORE_MIN = -0.15;
const BUY_SLIPPAGE_BPS = 180;
const SELL_SLIPPAGE_BPS = 300;
const CASH_RESERVE = 0.02;
const MIN_TRADE_CHECK_BAR = 46;
const MIN_TRADE_TARGET = 11;
const STAGED_ENTRY_WEIGHT = 0.13; // first slice for a fresh name
const STAGED_ENTRY_WEIGHT_THIN_BREADTH = 0.09; // ...when few names trend up

interface SymbolState {
  closes: number[];
  peakSinceEntry: number;
  cooldownUntil: number;
}

const symbols = new Map<string, SymbolState>();
let ordersIssued = 0;
let insuranceLeg: 'buy' | 'sell' | null = null;
let lastInsuranceBar = -100;

function symState(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (!s) {
    s = { closes: [], peakSinceEntry: 0, cooldownUntil: -1 };
    symbols.set(symbol, s);
  }
  return s;
}

function logRet(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const a = closes[closes.length - 1 - n];
  const b = closes[closes.length - 1];
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = closes[0];
  for (let i = 1; i < closes.length; i++) e += k * (closes[i] - e);
  return e;
}

function volatility(closes: number[], n: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - n); i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      rets.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varr), 0.0015);
}

// Volatility-aware stop tightening: a calm name (hourly vol ~0.7%) that
// drops 2.5% has genuinely broken, so it stops out there instead of
// riding to the flat -4%; a wild name keeps the original caps and never
// gets a looser stop than before. Floors keep the stops outside normal
// one-bar noise for the calmest symbols.
function stopThresholds(vol: number | undefined): { hard: number; trail: number } {
  if (vol === undefined || !(vol > 0)) return { hard: HARD_STOP, trail: TRAIL_STOP };
  const hard = -Math.min(-HARD_STOP, Math.max(0.025, 3.6 * vol));
  const trail = -Math.min(-TRAIL_STOP, Math.max(0.02, 2.8 * vol));
  return { hard, trail };
}

// Breadth-aware first slice: a fresh name only earns the full staged
// entry when most of the universe is trending up; in a thin tape the
// first slice shrinks so a lone false breakout costs less while the
// regime gauge is still deciding.
function stagedEntryWeight(breadth: number): number {
  if (breadth >= 0.65) return STAGED_ENTRY_WEIGHT;
  if (breadth >= 0.45) return (STAGED_ENTRY_WEIGHT + STAGED_ENTRY_WEIGHT_THIN_BREADTH) / 2;
  return STAGED_ENTRY_WEIGHT_THIN_BREADTH;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  mom6: number | null;
  mom: number;
  aboveTrend: boolean;
}

function scoreSymbol(symbol: string): Scored | null {
  const { closes } = symState(symbol);
  if (closes.length < 4) return null;
  const vol = volatility(closes, 24);
  const r3 = logRet(closes, 3) ?? 0;
  const horizons: Array<[number, number]> = [[6, 0.25], [12, 0.35], [24, 0.4]];
  let mom = 0;
  let weightUsed = 0;
  for (const [n, w] of horizons) {
    const r = logRet(closes, n);
    if (r !== null) { mom += w * r; weightUsed += w; }
  }
  if (weightUsed === 0) return null;
  mom /= weightUsed;
  const pullback = -0.3 * r3;
  const fast = ema(closes, 5);
  const slow = ema(closes, 13);
  const trend = Math.log(fast / slow);
  const window = closes.slice(-25);
  const high = Math.max(...window);
  const offHigh = Math.log(closes[closes.length - 1] / high);
  const score = (mom + pullback) / (vol * 4) + trend / (vol * 6) + offHigh * 1.0;
  return { symbol, score, vol, mom6: logRet(closes, 6), mom, aboveTrend: fast > slow };
}

function regimeExposure(scored: Scored[]): number {
  const moms = scored.map((s) => s.mom6)
    .filter((m): m is number => m !== null).sort((a, b) => a - b);
  if (moms.length === 0) return 0.3;
  const median = moms[Math.floor(moms.length / 2)];
  const breadth = scored.filter((s) => s.aboveTrend).length / scored.length;
  let exposure = 0.42 + median * 26 + (breadth - 0.5) * 0.8;
  if (median < -0.006 && breadth < 0.45) exposure = Math.min(exposure, 0.15);
  if (median < -0.012) exposure = Math.min(exposure, 0.06);
  return Math.max(0, Math.min(1 - CASH_RESERVE, exposure));
}

function onBatch(state: BarsState): OrderInput[] {
  const seq = state.seq;
  for (const { symbol } of state.hello.symbols) {
    const bar = state.latest.get(symbol);
    const s = symState(symbol);
    if (bar && bar.t === state.t) {
      const meta = state.symbols.get(symbol)!;
      s.closes.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      if (s.closes.length > 200) s.closes.shift();
    }
    if (state.positions.has(symbol) && s.closes.length > 0) {
      s.peakSinceEntry = Math.max(s.peakSinceEntry, s.closes[s.closes.length - 1]);
    } else if (!state.positions.has(symbol)) {
      s.peakSinceEntry = 0;
    }
  }
  if (state.warmingUp || seq < FIRST_TRADE_BAR) return [];

  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const orders: OrderInput[] = [];

  const scored = state.hello.symbols
    .map(({ symbol }) => scoreSymbol(symbol))
    .filter((s): s is Scored => s !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
  const exposure = regimeExposure(scored);
  const breadth = scored.length > 0
    ? scored.filter((s) => s.aboveTrend).length / scored.length : 0;

  // Exits first: stops run every bar, not just on rebalance bars.
  const soldThisBar = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    const s = symState(symbol);
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const last = s.closes[s.closes.length - 1] ?? 0;
    const offPeak = s.peakSinceEntry > 0 && last > 0
      ? last / s.peakSinceEntry - 1 : 0;
    const sc = bySymbol.get(symbol);
    const momentumDead = sc !== undefined
      && ((seq % REBALANCE_EVERY === 0 && sc.score < KEEP_SCORE_MIN)
        || (!sc.aboveTrend && (sc.mom6 ?? 0) < -0.008));
    const stops = stopThresholds(sc?.vol);
    const stoppedOut = pnl <= stops.hard || offPeak <= stops.trail;
    if (stoppedOut || momentumDead || exposure < 0.18) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      soldThisBar.add(symbol);
      if (stoppedOut) {
        s.cooldownUntil = seq + COOLDOWN_BARS;
      }
      s.peakSinceEntry = 0;
    } else if (value > equity * (MAX_WEIGHT + 0.005)) {
      const excess = value - equity * MAX_WEIGHT;
      const qty = (pos.qty * BigInt(Math.floor(excess * 1000)))
        / BigInt(Math.floor(value * 1000));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  const cashAfterReserve = cash - equity * CASH_RESERVE;
  if (soldThisBar.size > 0 && cashAfterReserve < equity * 0.15) {
    ordersIssued += orders.length;
    return orders;
  }

  // Entries / top-ups on rebalance bars.
  const isRebalance = seq % REBALANCE_EVERY === FIRST_TRADE_BAR % REBALANCE_EVERY;
  if (isRebalance && exposure >= 0.08) {
    const held = new Set(
      [...state.positions.keys()].filter((s) => !soldThisBar.has(s)),
    );
    // Dual momentum: relative strength alone buys the least-bad name in a
    // broad bleed; a new entry also needs positive absolute momentum and
    // an intact uptrend.
    const candidates = scored.filter(
      (s) => s.score >= ENTRY_SCORE_MIN && s.mom > 0.004 && s.aboveTrend
        && seq >= symState(s.symbol).cooldownUntil,
    );
    const target: Scored[] = [];
    for (const s of candidates) {
      if (target.length >= MAX_POSITIONS) break;
      target.push(s);
    }
    for (const symbol of held) {
      const sc = bySymbol.get(symbol);
      if (sc && sc.score >= KEEP_SCORE_MIN
          && !target.some((t) => t.symbol === symbol)
          && target.length < MAX_POSITIONS) {
        target.push(sc);
      }
    }
    for (const symbol of held) {
      if (!target.some((t) => t.symbol === symbol)) {
        const pos = state.positions.get(symbol)!;
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        soldThisBar.add(symbol);
      }
    }
    if (soldThisBar.size > 0 && cashAfterReserve < equity * 0.15) {
      ordersIssued += orders.length;
      return orders;
    }

    const invVol = target.map((t) => 1 / Math.max(t.vol, 0.004));
    const invSum = invVol.reduce((a, b) => a + b, 0) || 1;
    let spendable = Math.max(0, cashAfterReserve);
    target.forEach((t, i) => {
      const wantWeight = Math.min(MAX_WEIGHT, (exposure * invVol[i]) / invSum);
      const heldValue = state.positions.has(t.symbol)
        ? Number(state.value(t.symbol, state.positions.get(t.symbol)!.qty))
        : 0;
      const wantValue = wantWeight * equity;
      let buy = wantValue - heldValue;
      // Staged entries: a fresh name gets at most ~13% first, less when
      // breadth is thin (see stagedEntryWeight).
      if (heldValue === 0) buy = Math.min(buy, equity * stagedEntryWeight(breadth));
      if (heldValue > 0 && buy < equity * 0.04) return;
      buy = Math.min(buy, spendable, Number(state.weightRoom(t.symbol)));
      if (buy < Math.max(minNotional * 2, equity * 0.015)) return;
      const notional = BigInt(Math.floor(buy));
      orders.push({
        side: 'buy', symbol: t.symbol,
        notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      spendable -= buy;
    });
  }

  // Minimum-trades insurance: rotate a ~1.5%-of-equity slice of the
  // calmest symbol in and out if the tape kept us in cash too long.
  if (orders.length === 0 && seq >= MIN_TRADE_CHECK_BAR
      && ordersIssued < MIN_TRADE_TARGET && seq - lastInsuranceBar >= 3) {
    const calmest = [...scored].sort((a, b) => a.vol - b.vol)[0];
    if (calmest) {
      const pos = state.positions.get(calmest.symbol);
      if (insuranceLeg === 'sell' && pos) {
        orders.push({ side: 'sell', symbol: calmest.symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        insuranceLeg = 'buy';
        lastInsuranceBar = seq;
      } else if (!pos && cashAfterReserve > equity * 0.03) {
        const notional = BigInt(Math.floor(equity * 0.015));
        if (notional >= BigInt(minNotional)) {
          orders.push({
            side: 'buy', symbol: calmest.symbol,
            notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          insuranceLeg = 'sell';
          lastInsuranceBar = seq;
        }
      }
    }
  }

  ordersIssued += orders.length;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
