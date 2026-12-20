// Breadth-Scaled Momentum Rotation
// Hourly Solana trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy summary
// ----------------
// Cross-sectional momentum with volatility scaling and breadth-based
// exposure control:
//   * Each symbol is scored by a weighted blend of 3h/6h/12h/24h returns
//     (heaviest on 6-12h), normalised by recent realised volatility, plus a
//     small EMA12/EMA24 trend term. Only positive-score symbols qualify.
//   * Market breadth (fraction of symbols up over 12h, and the median 12h
//     return) scales total exposure from defensive (~20-40% invested) to
//     fully invested (~95%). In a falling tape most capital sits in cash,
//     which is how the bot can beat buy-and-hold on a down window.
//   * The top 3-4 candidates are held with inverse-volatility weights,
//     each capped at 24% of equity (inside the 25% protocol cap).
//   * Rebalancing happens at most every 6 bars to keep fee/impact drag low,
//     but exits are immediate: a clearly negative score, a collapse in
//     rank, or an ~8% drop below average cost triggers a full exit.
//   * Buy size is also capped by available cash and by pool depth, so a
//     thin pool never receives an order large enough to move it badly.
//   * Positions are NOT flattened at the end; they are marked to market
//     and flattening would only pay fees.
//
// Determinism: no randomness, no clocks, no network, no environment reads.
// Identical input produces byte-identical output.

import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

// Any file access would be resolved relative to this script, never the
// process working directory. (This bot writes nothing but stdout replies.)
const scriptDir = dirname(fileURLToPath(import.meta.url));
void scriptDir;

// ---------------------------------------------------------------- constants
const MIN_HISTORY = 13; // bars required before the first buys
const REBALANCE_EVERY = 6; // batches between scheduled rebalances
const MAX_WEIGHT = 0.235; // per-asset cap, buffer under the 25% protocol cap
// (a buy sized at exactly 24% could drift over the cap by fill time if
// equity dips between decision and the next bar's open)
const MAX_ORDERS = 16;
const MAX_SLIPPAGE_BPS = 125;
const STOP_LOSS = 0.08; // exit if ~8% below average cost
const TOP_UP_GAP = 0.04; // only top up if underweight by >4% of equity
const CASH_BUFFER = 0.015; // keep ~1.5% of equity in cash
const DEPTH_FRACTION = 0.02; // buy at most 2% of the thinnest pool hop

// ------------------------------------------------------------------- state
const symbols = new Map(); // symbol -> {priceScale, qtyScale, closes[], depth}
let quoteScale = 6;
let minNotional = 1000000; // micro-USDC, overwritten from hello caps/fees
let maxWeightBps = 2500;
let batchesSeen = 0;
let lastRebalanceAt = -1000;
let filledTrades = 0;
let emittedOrders = 0;
const pendingBuys = new Map(); // symbol -> batch index the buy was sent
const pendingSells = new Map(); // symbol -> batch index the sell was sent
const boughtAt = new Map(); // symbol -> batch index its buy was sent
const MIN_HOLD_BARS = 3; // no score/rank exit this soon after buying

// ----------------------------------------------------------------- helpers
function toNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function ema(values, period) {
  if (values.length === 0) return NaN;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

// Return over `hours` bars, or null if there is not enough history.
function horizonReturn(closes, hours) {
  const n = closes.length;
  if (n <= hours) return null;
  const past = closes[n - 1 - hours];
  const now = closes[n - 1];
  if (!(past > 0) || !(now > 0)) return null;
  return now / past - 1;
}

// Stdev of hourly log returns over the recent window, floored so that a
// dead-flat series does not produce an infinite score.
function realisedVol(closes) {
  const window = closes.slice(-25);
  const rets = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i] > 0 && window[i - 1] > 0) {
      rets.push(Math.log(window[i] / window[i - 1]));
    }
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function scoreSymbol(info) {
  const closes = info.closes;
  const vol = realisedVol(closes);
  // Weighted multi-horizon momentum; missing long horizons (early on)
  // redistribute their weight onto the horizons we do have.
  const horizons = [
    [3, 0.15],
    [6, 0.3],
    [12, 0.35],
    [24, 0.2],
  ];
  let weighted = 0;
  let weightSum = 0;
  for (const [hours, weight] of horizons) {
    const r = horizonReturn(closes, hours);
    if (r !== null) {
      weighted += r * weight;
      weightSum += weight;
    }
  }
  if (weightSum === 0) return { score: -Infinity, vol, r12: null };
  weighted /= weightSum;

  const last = closes[closes.length - 1];
  const ema12 = ema(closes.slice(-36), 12);
  const ema24 = ema(closes.slice(-48), 24);
  let trend = 0;
  if (ema12 > 0 && ema24 > 0 && last > 0) {
    trend = 0.6 * (last / ema12 - 1) + 0.4 * (ema12 / ema24 - 1);
  }
  const trendTerm = clamp(trend / (vol * 4), -1, 1) * 0.35;
  const score = weighted / (vol * 3) + trendTerm;
  return { score, vol, r12: horizonReturn(closes, 12) };
}

// Total target exposure from market breadth.
function targetExposure(breadth, medianR12) {
  let exposure = 0.25 + 0.7 * breadth;
  if (medianR12 > 0.01) exposure += 0.05;
  if (medianR12 < -0.01) exposure -= 0.15;
  if (medianR12 < -0.03) exposure -= 0.15;
  return clamp(exposure, 0.2, 0.95);
}

// Inverse-volatility weights for the chosen symbols, capped per asset with
// the excess redistributed to the uncapped names.
function targetWeights(chosen, exposure) {
  const cap = Math.min(MAX_WEIGHT, maxWeightBps / 10000 - 0.01);
  const weights = new Map();
  let remaining = [...chosen];
  let budget = exposure;
  while (remaining.length > 0 && budget > 0) {
    const invSum = remaining.reduce((a, c) => a + 1 / c.vol, 0);
    const capped = [];
    for (const c of remaining) {
      const w = (budget * (1 / c.vol)) / invSum;
      if (w >= cap) capped.push(c);
      else weights.set(c.symbol, w);
    }
    if (capped.length === 0) break;
    for (const c of capped) {
      weights.set(c.symbol, cap);
      budget -= cap;
    }
    remaining = remaining.filter((c) => !capped.includes(c));
    for (const c of remaining) weights.delete(c.symbol);
  }
  return weights;
}

// --------------------------------------------------------------- decisions
function decide(batch) {
  const orders = [];
  let orderSeq = 0;
  const nextId = (symbol) => {
    orderSeq += 1;
    const clean = String(symbol).replace(/[^A-Za-z0-9_-]/g, "");
    return "o" + batch.seq + "-" + orderSeq + "-" + clean;
  };

  const account = batch.account || {};
  const equity = toNum(account.equity_quote_units);
  const cash = toNum(account.cash_quote_units);
  if (!(equity > 0)) return orders;

  // Current holdings: symbol -> {qtyRaw (exact string), valueMicro, avgCost}
  const holdings = new Map();
  const positions = Array.isArray(account.positions) ? account.positions : [];
  for (const pos of positions) {
    if (!pos || typeof pos.symbol !== "string") continue;
    const info = symbols.get(pos.symbol);
    const qtyRaw = String(pos.qty);
    const qty = toNum(qtyRaw);
    if (!(qty > 0)) continue;
    const qtyScale = info ? info.qtyScale : 0;
    const qtyUnits = qty / Math.pow(10, qtyScale);
    const lastClose =
      info && info.closes.length > 0 ? info.closes[info.closes.length - 1] : 0;
    const costMicro = toNum(pos.cost_quote_units);
    const avgCost =
      qtyUnits > 0 && costMicro > 0
        ? costMicro / Math.pow(10, quoteScale) / qtyUnits
        : 0;
    holdings.set(pos.symbol, {
      qtyRaw,
      valueMicro: qtyUnits * lastClose * Math.pow(10, quoteScale),
      avgCost,
      lastClose,
    });
  }

  // Score every symbol with enough history.
  const scored = [];
  for (const [symbol, info] of symbols) {
    if (info.closes.length < MIN_HISTORY) continue;
    const { score, vol, r12 } = scoreSymbol(info);
    if (!Number.isFinite(score)) continue;
    scored.push({ symbol, score, vol, r12, info });
  }
  if (scored.length === 0) return orders;
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const rankOf = new Map(scored.map((s, i) => [s.symbol, i]));
  const scoreOf = new Map(scored.map((s) => [s.symbol, s.score]));

  // Breadth over the symbols we can measure.
  const r12s = scored.map((s) => s.r12).filter((r) => r !== null);
  const breadth =
    r12s.length > 0 ? r12s.filter((r) => r > 0).length / r12s.length : 0.5;
  const exposure = targetExposure(breadth, median(r12s));

  // Target set: top 3-4 positive-score candidates.
  const positives = scored.filter((s) => s.score > 0.05);
  const wantCount = positives.length >= 4 && breadth >= 0.5 ? 4 : 3;
  const chosen = positives.slice(0, wantCount);
  const chosenSet = new Set(chosen.map((c) => c.symbol));
  const weights = targetWeights(chosen, exposure);

  const isRebalance = batchesSeen - lastRebalanceAt >= REBALANCE_EVERY;
  const soldThisBatch = new Set();
  let cashReserved = 0; // buys already queued in this reply

  const sellFull = (symbol) => {
    const holding = holdings.get(symbol);
    if (!holding || soldThisBatch.has(symbol)) return false;
    if (orders.length >= MAX_ORDERS) return false;
    if (pendingSells.has(symbol)) return false;
    orders.push({
      side: "sell",
      client_id: nextId(symbol),
      symbol,
      qty: holding.qtyRaw,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    soldThisBatch.add(symbol);
    pendingSells.set(symbol, batchesSeen);
    boughtAt.delete(symbol);
    return true;
  };

  // 1) Immediate exits, checked every batch regardless of rebalance timing.
  for (const symbol of holdings.keys()) {
    const holding = holdings.get(symbol);
    const score = scoreOf.get(symbol);
    const rank = rankOf.get(symbol);
    const stopHit =
      holding.avgCost > 0 &&
      holding.lastClose > 0 &&
      holding.lastClose < holding.avgCost * (1 - STOP_LOSS);
    const scoreDead = score !== undefined && score < -0.5;
    const rankCollapsed =
      rank !== undefined && rank >= 5 && score !== undefined && score < 0;
    // Whipsaw guard: a position bought in the last few bars is not sold
    // on score/rank noise alone (the stop-loss still applies).
    const young =
      boughtAt.has(symbol) && batchesSeen - boughtAt.get(symbol) < MIN_HOLD_BARS;
    if (stopHit || (!young && (scoreDead || rankCollapsed))) sellFull(symbol);
  }

  // 2) Scheduled rebalance: rotate out of names no longer targeted, then
  //    buy / top up the target set.
  if (isRebalance && chosen.length > 0) {
    lastRebalanceAt = batchesSeen;
    for (const symbol of holdings.keys()) {
      if (chosenSet.has(symbol)) continue;
      // Hysteresis: a borderline holding (still positive score, still near
      // the top ranks) is kept rather than churned out for a marginal rank
      // difference — the round trip costs fees + impact twice. Only rotate
      // out when the name has genuinely faded, or we hold too many names.
      const score = scoreOf.get(symbol);
      const rank = rankOf.get(symbol);
      const borderline =
        score !== undefined && score > 0.2 && rank !== undefined && rank <= 4;
      if (borderline && holdings.size <= 4) continue;
      if (
        boughtAt.has(symbol) &&
        batchesSeen - boughtAt.get(symbol) < MIN_HOLD_BARS
      ) {
        continue; // whipsaw guard, as for immediate exits
      }
      sellFull(symbol);
    }
    const spendable =
      (Number.isFinite(cash) ? cash : 0) - CASH_BUFFER * equity;
    for (const c of chosen) {
      if (orders.length >= MAX_ORDERS) break;
      if (pendingBuys.has(c.symbol) || soldThisBatch.has(c.symbol)) continue;
      const targetMicro = (weights.get(c.symbol) || 0) * equity;
      const holding = holdings.get(c.symbol);
      const currentMicro = holding ? holding.valueMicro : 0;
      const gap = targetMicro - currentMicro;
      if (holding && gap <= TOP_UP_GAP * equity) continue;
      if (!holding && gap <= 0) continue;

      // Cap by cash actually available (sale proceeds land next bar, so
      // they cannot fund this bar's buys) and by pool depth.
      let notional = Math.min(gap, spendable - cashReserved);
      const depth = c.info.depthMicro;
      if (depth > 0) notional = Math.min(notional, depth * DEPTH_FRACTION);
      notional = Math.floor(notional);
      if (notional < minNotional) continue;
      if (notional < 0.003 * equity && holding) continue; // dust top-up
      orders.push({
        side: "buy",
        client_id: nextId(c.symbol),
        symbol: c.symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashReserved += notional;
      pendingBuys.set(c.symbol, batchesSeen);
    }
  }

  // 3) Minimum-trade guardrail: if we are deep into the window and still
  //    short of 8 filled trades, force one modest rotation (trim the
  //    weakest holding, add the best positive name we do not hold).
  const tradesSoFar = Math.max(filledTrades, 0);
  if (
    batchesSeen >= 40 &&
    batchesSeen % REBALANCE_EVERY === 0 &&
    tradesSoFar + orders.length < 8 &&
    orders.length === 0
  ) {
    const weakestHeld = [...holdings.keys()]
      .filter((s) => !soldThisBatch.has(s))
      .sort((a, b) => (scoreOf.get(a) ?? 0) - (scoreOf.get(b) ?? 0))[0];
    const bestNotHeld = positives.find(
      (p) => !holdings.has(p.symbol) && !pendingBuys.has(p.symbol),
    );
    if (weakestHeld && bestNotHeld) {
      sellFull(weakestHeld);
      const spendable =
        (Number.isFinite(cash) ? cash : 0) - CASH_BUFFER * equity;
      let notional = Math.min(0.12 * equity, spendable);
      const depth = bestNotHeld.info.depthMicro;
      if (depth > 0) notional = Math.min(notional, depth * DEPTH_FRACTION);
      notional = Math.floor(notional);
      if (notional >= minNotional && orders.length < MAX_ORDERS) {
        orders.push({
          side: "buy",
          client_id: nextId(bestNotHeld.symbol),
          symbol: bestNotHeld.symbol,
          notional_quote_units: String(notional),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        pendingBuys.set(bestNotHeld.symbol, batchesSeen);
      }
    } else if (!weakestHeld && bestNotHeld) {
      // Nothing held at all: a single modest buy still moves the count.
      const spendable =
        (Number.isFinite(cash) ? cash : 0) - CASH_BUFFER * equity;
      let notional = Math.min(0.12 * equity, spendable);
      const depth = bestNotHeld.info.depthMicro;
      if (depth > 0) notional = Math.min(notional, depth * DEPTH_FRACTION);
      notional = Math.floor(notional);
      if (notional >= minNotional && orders.length < MAX_ORDERS) {
        orders.push({
          side: "buy",
          client_id: nextId(bestNotHeld.symbol),
          symbol: bestNotHeld.symbol,
          notional_quote_units: String(notional),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        pendingBuys.set(bestNotHeld.symbol, batchesSeen);
      }
    }
  }

  for (const order of orders) {
    if (order.side === "buy" && !holdings.has(order.symbol)) {
      boughtAt.set(order.symbol, batchesSeen);
    }
  }

  // Sale proceeds land next bar and cannot fund this bar's buys, so a
  // rotation otherwise leaves cash idle for up to 6 bars. Pull the next
  // rebalance forward to the very next batch whenever we sold something:
  // proceeds get deployed (or deliberately held, if breadth is weak) at
  // once, then the normal 6-bar cadence resumes from there. The top-up
  // gap threshold prevents this from turning into hourly churn.
  if (soldThisBatch.size > 0) {
    lastRebalanceAt = Math.min(
      lastRebalanceAt,
      batchesSeen - REBALANCE_EVERY + 1,
    );
  }

  emittedOrders += orders.length;
  return orders;
}

// ------------------------------------------------------------ message flow
function handleHello(msg) {
  if (msg.capital && Number.isFinite(toNum(msg.capital.quote_scale))) {
    quoteScale = toNum(msg.capital.quote_scale);
  }
  if (msg.fees && Number.isFinite(toNum(msg.fees.min_notional_quote_units))) {
    minNotional = toNum(msg.fees.min_notional_quote_units);
  }
  if (msg.caps && Number.isFinite(toNum(msg.caps.max_weight_bps))) {
    maxWeightBps = toNum(msg.caps.max_weight_bps);
  }
  const list = Array.isArray(msg.symbols) ? msg.symbols : [];
  for (const entry of list) {
    if (!entry || typeof entry.symbol !== "string") continue;
    if (!symbols.has(entry.symbol)) {
      symbols.set(entry.symbol, {
        priceScale: toNum(entry.price_scale) || 0,
        qtyScale: toNum(entry.qty_scale) || 0,
        closes: [],
        depthMicro: 0,
      });
    }
  }
}

function handleBatch(msg) {
  batchesSeen += 1;

  // Expire pending orders older than two batches: with 1-bar latency a
  // fill (or rejection) is visible by then, so the symbol is free again.
  for (const [symbol, at] of pendingBuys) {
    if (batchesSeen - at > 2) pendingBuys.delete(symbol);
  }
  for (const [symbol, at] of pendingSells) {
    if (batchesSeen - at > 2) pendingSells.delete(symbol);
  }

  // Count filled trades for the minimum-trade guardrail.
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const fill of fills) {
    if (!fill) continue;
    const status = String(fill.status || "").toLowerCase();
    if (status === "filled" || status === "fill" || status === "complete") {
      filledTrades += 1;
      if (typeof fill.symbol === "string") {
        pendingBuys.delete(fill.symbol);
        pendingSells.delete(fill.symbol);
      }
    }
  }

  // Record closes and the thinnest pool hop for impact control.
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  for (const bar of bars) {
    if (!bar || typeof bar.symbol !== "string") continue;
    let info = symbols.get(bar.symbol);
    if (!info) {
      info = { priceScale: 0, qtyScale: 0, closes: [], depthMicro: 0 };
      symbols.set(bar.symbol, info);
    }
    const closeRaw = toNum(bar.c);
    if (closeRaw > 0) {
      info.closes.push(closeRaw / Math.pow(10, info.priceScale));
      if (info.closes.length > 200) info.closes.shift();
    }
    const hops = []
      .concat(Array.isArray(bar.c_depth) ? bar.c_depth : [])
      .concat(Array.isArray(bar.o_depth) ? bar.o_depth : [])
      .map(toNum)
      .filter((d) => d > 0);
    if (hops.length > 0) info.depthMicro = Math.min(...hops);
  }

  let orders = [];
  try {
    orders = decide(msg);
  } catch (err) {
    orders = []; // never fail to reply; an empty reply is always legal
  }
  const reply = { type: "reply", seq: msg.seq, orders };
  process.stdout.write(JSON.stringify(reply) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    return; // ignore malformed lines
  }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "hello") handleHello(msg);
  else if (msg.type === "batch") handleBatch(msg);
  // "done" and anything unknown need no reply.
});
rl.on("close", () => {
  process.exit(0);
});
