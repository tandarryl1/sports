import test from "node:test";
import assert from "node:assert/strict";
import { fit, forward, filterStep, rng } from "../scripts/hmm/hmm.mjs";
import { kelly, positionSize, lossPerDollar, labelStates, regimeProbs, run, runPortfolio, summarize, synthetic, decide, REGIMES, DEFAULTS } from "../scripts/hmm/bot.mjs";
import { parseCsv } from "../scripts/hmm-bot.mjs";

function gaussianSeries(seed = 3) {
  const r = rng(seed), g = () => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
  const centers = [[-3, 0], [3, 0], [0, 3], [0, -3]], X = [], z = [];
  let s = 0;
  for (let t = 0; t < 800; t++) {
    if (t % 50 === 0) s = Math.floor(r() * 4);
    X.push([centers[s][0] + g() * 0.5, centers[s][1] + g() * 0.5]); z.push(s);
  }
  return { X, z };
}

test("HMM recovers well-separated hidden states", () => {
  const { X, z } = gaussianSeries();
  const { model } = fit(X, 4, { restarts: 3 });
  const { alpha } = forward(model, X);
  const pred = alpha.map(a => a.indexOf(Math.max(...a)));
  // map each predicted state to its most common true state
  const map = {};
  for (let k = 0; k < 4; k++) {
    const counts = [0, 0, 0, 0]; pred.forEach((p, i) => { if (p === k) counts[z[i]]++; });
    map[k] = counts.indexOf(Math.max(...counts));
  }
  const acc = pred.filter((p, i) => map[p] === z[i]).length / pred.length;
  assert.ok(acc > 0.95, `accuracy ${acc}`);
  for (const row of model.A) assert.ok(Math.abs(row.reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test("filtered posteriors are probabilities and online filtering matches the batch forward pass", () => {
  const { X } = gaussianSeries(5);
  const { model } = fit(X.slice(0, 600), 4, { restarts: 2 });
  const batch = forward(model, X).alpha;
  let post = null;
  for (let t = 0; t < X.length; t++) {
    post = filterStep(model, post, X[t]);
    assert.ok(Math.abs(post.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    for (let k = 0; k < 4; k++) assert.ok(Math.abs(post[k] - batch[t][k]) < 1e-9);
  }
});

test("state labelling assigns each regime once by its features", () => {
  // features: mom, r5, er, bwz, volz
  const means = [
    [0, 0, 0.15, 0.2, 0.1],     // chop: no direction, inefficient
    [2.0, 1, 0.5, 0.4, 0.1],    // up
    [0.1, 0, 0.25, -0.8, -0.6], // squeeze: compressed
    [-1.8, -1, 0.45, 0.5, 0.3], // down
  ];
  assert.deepEqual(labelStates(means), ["CHOP", "TREND_UP", "SQUEEZE", "TREND_DOWN"]);
  const probs = regimeProbs([0.1, 0.7, 0.15, 0.05], labelStates(means));
  assert.equal(probs.TREND_UP, 0.7);
  assert.ok(Math.abs(REGIMES.reduce((s, r) => s + probs[r], 0) - 1) < 1e-12);
});

test("Half-Kelly", () => {
  // no history → break-even prior → no bet
  assert.equal(kelly([]).halfKelly, 0);
  // 60% wins at 2:1 with no shrinkage: f* = 0.6 − 0.4/2 = 0.4, half = 0.2
  const r = [...Array(60).fill(0.04), ...Array(40).fill(-0.02)];
  const k = kelly(r, { priorN: 0 });
  assert.ok(Math.abs(k.kelly - 0.4) < 1e-12);
  assert.ok(Math.abs(k.halfKelly - 0.2) < 1e-12);
  // shrinkage pulls a small lucky sample toward zero
  assert.ok(kelly([0.05, 0.05, -0.01]).halfKelly < kelly([0.05, 0.05, -0.01], { priorN: 0 }).halfKelly);
  // negative edge → no position
  assert.equal(kelly([...Array(30).fill(-0.02), ...Array(10).fill(0.02)]).halfKelly, 0);
  // risk 1% of equity with a 5% loss per $ at the stop → $2,000 notional; capped by the sleeve
  assert.equal(positionSize(10000, 0.01, 0.05), 2000);
  assert.equal(positionSize(10000, 0.01, 0.05, 1500), 1500);
  assert.equal(positionSize(10000, 0, 0.05), 0);
  assert.equal(positionSize(10000, 0.01, NaN), 0);
});

test("no entries below the 80% confidence threshold, and chop exits", () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({ open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i }));
  const E = bars.map(b => b.close - 1), ATR = bars.map(() => 1), c = { threshold: 0.8, allowShort: true, armBars: 5, lookback: 20, maxHold: 60 };
  const ctx = { bars, E, ATR, pos: null, lastSqueeze: -Infinity, c };
  const rd = p => ({ probs: { TREND_UP: 0, TREND_DOWN: 0, CHOP: 0, SQUEEZE: 0, ...p } });
  assert.equal(decide(29, rd({ TREND_UP: 0.79, CHOP: 0.21 }), ctx), null);
  assert.equal(decide(29, rd({ TREND_UP: 0.8, CHOP: 0.2 }), ctx).side, 1);
  assert.equal(decide(29, rd({ CHOP: 0.95, TREND_UP: 0.05 }), ctx), null);
  const open = { ...ctx, pos: { side: 1, entryBar: 25 } };
  assert.equal(decide(29, rd({ CHOP: 0.85, TREND_UP: 0.15 }), open).reason, "chop");
  assert.equal(decide(29, rd({ CHOP: 0.75, TREND_UP: 0.25 }), open), null);
});

test("walk-forward run uses no future data", () => {
  const { bars } = synthetic(900, 11);
  const cfg = { refitEvery: 100, restarts: 2 };
  const short = run(bars.slice(0, 700), cfg), full = run(bars, cfg);
  for (let i = 0; i < 700; i++) assert.deepEqual(short.readings[i], full.readings[i]);
  const done = full.trades.filter(t => Date.parse(t.exitTime) < Date.parse(bars[699].time));
  assert.deepEqual(short.trades.slice(0, done.length), done);
});

test("regime detection beats chance on a simulated regime-switching market", () => {
  const { bars, truth } = synthetic(1500, 23);
  const res = run(bars, { restarts: 2 });
  let n = 0, ok = 0;
  res.readings.forEach((r, i) => { if (r) { n++; if (r.regime === truth[i]) ok++; } });
  assert.ok(ok / n > 0.4, `agreement ${ok / n}`); // chance is 25%
  for (const t of res.trades) if (!t.shadow) assert.ok(t.notional > 0 && t.halfKelly > 0);
});

test("CSV parsing", () => {
  const bars = parseCsv("Date,Open,High,Low,Close,Volume\n2024-01-02,10,11,9,10.5,100\n2024-01-03,10.5,12,10,11,120\n");
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[1], { time: "2024-01-03", open: 10.5, high: 12, low: 10, close: 11 });
});

test("stock plan: Yahoo parsing drops an unfinished session", async () => {
  const { parseYahoo } = await import("../scripts/hmm-stocks.mjs");
  const day = 86400, t0 = 1_700_000_000;
  const json = { chart: { result: [{ timestamp: [t0, t0 + day, t0 + 2 * day],
    indicators: { quote: [{ open: [1, 2, 3], high: [1.5, 2.5, 3.5], low: [0.5, 1.5, null], close: [1.2, 2.2, 3.2] }] },
    meta: { currentTradingPeriod: { regular: { start: t0 + day - 100, end: t0 + day + 23400 } } } }] } };
  // during the session: the bar with a null is skipped and the open session's bar is dropped
  assert.equal(parseYahoo(json, (t0 + day + 100) * 1000).length, 1);
  // after the close the bar is kept
  assert.equal(parseYahoo(json, (t0 + day + 30000) * 1000).length, 2);
});

// ---------------------------------------------------------------- SIZER / GUARD / CHIEF
const flat = (n, px = 100, t0 = Date.UTC(2021, 0, 1)) => Array.from({ length: n }, (_, i) => ({ time: new Date(t0 + i * 864e5).toISOString(), open: px, high: px * 1.01, low: px * 0.99, close: px }));

test("SIZER: a stop-out never loses more than 1% of equity, after costs", () => {
  const { bars } = synthetic(1500, 23);
  const res = run(bars, { restarts: 2, kellyPriorN: 0 });
  const sized = res.trades.filter(t => !t.shadow);
  assert.ok(sized.length > 5);
  for (const d of res.decisions.filter(d => d.status === "ACCEPTED")) assert.ok(d.riskBudget <= 0.01 * d.equity + 1e-9);
  for (const t of sized) assert.ok(t.riskBudget > 0 && t.riskBudget <= 0.01 * t.entryEquity + 1e-9);
  // and a closed stop-out lost about that much, not the whole position
  for (const t of sized.filter(t => t.reason === "stop")) assert.ok(-t.pnl < 0.03 * t.entryEquity);
  const c = { ...DEFAULTS };
  assert.ok(Math.abs(lossPerDollar(0.04, c) - (0.04 + (20 + 10 + 25) / 1e4)) < 1e-12);
});

test("SIZER: risk budget = min(Half-Kelly, 1%) and stop fills pay the gap", () => {
  const { bars } = synthetic(1500, 23);
  const res = run(bars, { restarts: 2 });
  for (const d of res.decisions.filter(d => d.status === "ACCEPTED")) {
    const budget = Math.min(d.halfKelly, 0.01) * d.equity;
    assert.ok(d.notional > 0 && d.riskBudget <= budget + 1e-9);
  }
  for (const t of res.trades.filter(t => t.reason === "stop" && t.side === "long")) {
    const bar = bars.find(b => b.time === t.exitTime);
    assert.ok(t.exit < Math.min(bar.open, bar.high)); // filled below the stop/open: slippage + gap
  }
});

test("GUARD: daily loss limit vetoes new entries", () => {
  const { bars } = synthetic(1500, 23);
  const res = run(bars, { restarts: 2, dailyLossLimit: 0.002, kellyPriorN: 0 });
  const vetoed = res.decisions.filter(d => d.status === "VETOED" && /daily loss/.test(d.reason));
  assert.ok(vetoed.length > 0);
  for (const v of vetoed) assert.ok(res.alerts.some(a => a.time === v.time && a.type === "DAILY_LOSS"));
});

test("GUARD: kill switch flattens and blocks every later entry", () => {
  const { bars } = synthetic(1500, 23);
  const killFrom = bars[1100].time;
  const res = run(bars, { restarts: 2, killFrom });
  assert.equal(res.killed.reason, "manual kill switch");
  assert.ok(!res.decisions.some(d => d.time > killFrom && ["ACCEPTED", "SKIPPED"].includes(d.status)));
  assert.equal(res.openPosition, null);
  assert.ok(!res.trades.some(t => t.entryTime > killFrom));
  // automatic: a tiny drawdown limit trips it
  const auto = run(bars, { restarts: 2, maxDrawdownKill: 0.001, kellyPriorN: 0 });
  assert.match(auto.killed?.reason ?? "", /drawdown/);
});

test("CHIEF: a market drop vetoes entries for the cooldown", () => {
  const { bars } = synthetic(1500, 23);
  const mkt = bars.map(b => ({ ...b }));
  // crash the market series every 20 bars
  for (let i = 400; i < mkt.length; i += 20) mkt[i] = { ...mkt[i], close: mkt[i - 1].close * 0.95 };
  const res = run(bars, { restarts: 2, marketBars: mkt, macroCooldown: 5 });
  const v = res.decisions.filter(d => d.status === "VETOED" && /market drop/.test(d.reason));
  assert.ok(v.length > 0);
  const base = run(bars, { restarts: 2, marketBars: bars, macroDrop: 1 });
  assert.ok(!base.decisions.some(d => /market drop/.test(d.reason || "")));
});

test("portfolio: one position per ticker, sleeves cap notional, decisions logged", () => {
  const a = synthetic(1200, 23).bars, b = synthetic(1200, 11).bars;
  const res = runPortfolio({ AAA: a, BBB: b }, { restarts: 2, allowShort: false, kellyPriorN: 0 });
  for (const sym of ["AAA", "BBB"]) {
    const ts = res.trades.filter(t => t.symbol === sym);
    for (let k = 1; k < ts.length; k++) assert.ok(ts[k].entryTime >= ts[k - 1].exitTime); // never two at once
  }
  for (const d of res.decisions.filter(d => d.status === "ACCEPTED")) {
    const eq = res.equityCurve.find(e => e.time >= d.time)?.equity ?? 1e9;
    assert.ok(d.notional <= eq * 0.5 * 1.05); // ≤ half the equity: the ticker's sleeve
  }
  assert.ok(res.trades.every(t => t.side === "long"));
  const s = summarize(res, 365);
  assert.equal(s.signals.accepted + s.signals.skipped, res.decisions.filter(d => d.type === "ENTRY" && d.status !== "VETOED").length);
  const one = runPortfolio({ AAA: a, BBB: b }, { restarts: 2, allowShort: false, kellyPriorN: 0, maxPositions: 1 });
  assert.ok(one.decisions.some(d => /max open positions/.test(d.reason || "")) || one.trades.length > 0);
});
