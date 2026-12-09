/**
 * HMM regime bot: features → 4-state Gaussian HMM → regime labels → trade rules → Half-Kelly size.
 *
 * Regimes
 *   TREND_UP    look for longs   (posterior ≥ threshold and close above its 20-bar EMA)
 *   TREND_DOWN  look for shorts  (posterior ≥ threshold and close below its 20-bar EMA)
 *   CHOP        sideways: no new entries, and open trades are closed
 *   SQUEEZE     volatility compression: arm a breakout; trade a close beyond the 20-bar
 *               high/low within ARM_BARS of a confident squeeze reading
 *
 * Every decision uses only bars up to and including the decision bar (filtered, not smoothed,
 * HMM probabilities; walk-forward refits), and fills at the next bar's open.
 */
import { fit, forward, filterStep, rng } from "./hmm.mjs";

export const REGIMES = ["TREND_UP", "TREND_DOWN", "CHOP", "SQUEEZE"];
export const FEATURES = ["mom", "r5", "er", "bwz", "volz"];

export const DEFAULTS = {
  threshold: 0.8,       // minimum HMM posterior before a regime can trigger a trade
  trainBars: 750,       // rolling training window (feature rows)
  minTrain: 250,        // first fit needs this many rows
  refitEvery: 50,       // refit the HMM every N bars
  restarts: 4,
  lookback: 20,         // momentum / EMA / Bollinger / Donchian length
  baseLen: 120,         // "normal" bandwidth & volatility baseline for squeeze detection
  armBars: 5,           // a breakout counts if it comes within N bars of a confident squeeze
  atrLen: 14,
  stopAtr: 2,           // initial stop distance
  trailAtr: 3,          // trailing stop distance (only ever tightens)
  maxHold: 60,          // bars
  costBps: 10,          // fees per side
  slippageBps: 5,       // adverse slippage on every fill
  stopSlippageBps: 25,  // extra adverse slippage when a stop fills (gaps)
  allowShort: true,
  maxLeverage: 1,       // notional cap per position, as a multiple of its ticker's equal share of equity
  maxRiskPct: 0.01,     // SIZER: a stop-out may lose at most 1% of equity (caps Half-Kelly)
  maxPositions: Infinity, // open positions across all tickers (always ≤ 1 per ticker)
  dailyLossLimit: 0.03, // GUARD: no new entries after equity falls 3% in a day
  maxDrawdownKill: 0.2, // GUARD: kill switch at a 20% drawdown from the peak (flatten, stop)
  killFrom: null,       // GUARD: manual kill switch from this time on
  macroDrop: 0.025,     // CHIEF: market drop that vetoes new entries ...
  macroBars: 1,         //        ... measured over this many bars
  macroCooldown: 3,     //        ... for this many bars
  marketSymbol: null,   // series used by CHIEF (single-asset runs default to the asset itself)
  tradeFrom: null,      // before this time, trades are tracked at zero size only (paper account start)
  precomputed: null,    // {SYM: {readings, fits}} from regimeReadings(), to skip refitting
  stopMode: "intrabar",  // "intrabar": a resting stop order fills during the bar; "close": stop checked on the close, exit next open
  kellyPriorN: 10,      // pseudo-trades of prior (50% win, 1:1 payoff → Kelly 0) to shrink toward
  kellyWindow: 100,     // Kelly uses the last N closed trades of the same setup
  startEquity: 10000,
  seed: 1,
};

// ------------------------------------------------------------------ helpers
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const std = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

export function ema(values, len) {
  const k = 2 / (len + 1), out = new Array(values.length);
  let e = values[0];
  for (let i = 0; i < values.length; i++) { e = i === 0 ? values[0] : values[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

export function atr(bars, len = 14) {
  const out = new Array(bars.length).fill(null);
  let a = null;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    a = a == null ? tr : (a * (len - 1) + tr) / len; // Wilder smoothing
    if (i >= len) out[i] = a;
  }
  return out;
}

/**
 * Feature rows (null until enough history):
 *   mom   20-bar log return ÷ (σ·√20)            trend strength and direction
 *   r5    5-bar log return ÷ (σ·√5)               short-term direction
 *   er    Kaufman efficiency ratio over 20 bars    1 = straight line, 0 = pure noise
 *   bwz   log Bollinger bandwidth − log of its 120-bar median   < 0 = compressed
 *   volz  log 20-bar σ − log of its 120-bar median               < 0 = quiet
 */
export function features(bars, { lookback = 20, baseLen = 120 } = {}) {
  const C = bars.map(b => b.close), n = C.length, L = lookback;
  const ret = C.map((c, i) => (i ? Math.log(c / C[i - 1]) : 0));
  const vol = new Array(n).fill(null), bw = new Array(n).fill(null);
  for (let i = L; i < n; i++) {
    vol[i] = std(ret.slice(i - L + 1, i + 1));
    const w = C.slice(i - L + 1, i + 1), m = mean(w);
    bw[i] = (4 * std(w)) / m;
  }
  const out = new Array(n).fill(null);
  for (let i = L + baseLen; i < n; i++) {
    const s = vol[i];
    if (!(s > 0) || !(bw[i] > 0)) continue;
    const mom = Math.log(C[i] / C[i - L]) / (s * Math.sqrt(L));
    const r5 = Math.log(C[i] / C[i - 5]) / (s * Math.sqrt(5));
    let path = 0; for (let j = i - L + 1; j <= i; j++) path += Math.abs(C[j] - C[j - 1]);
    const er = path > 0 ? Math.abs(C[i] - C[i - L]) / path : 0;
    const bwz = Math.log(bw[i]) - Math.log(median(bw.slice(i - baseLen + 1, i + 1)));
    const volz = Math.log(s) - Math.log(median(vol.slice(i - baseLen + 1, i + 1)));
    out[i] = [mom, r5, er, bwz, volz];
  }
  return out;
}

export function scaler(rows) {
  const D = rows[0].length, mu = [], sd = [];
  for (let d = 0; d < D; d++) { const col = rows.map(r => r[d]); mu.push(mean(col)); sd.push(std(col) || 1); }
  return { mu, sd, apply: r => r.map((v, d) => Math.max(-5, Math.min(5, (v - mu[d]) / sd[d]))) };
}

function permutations(a) {
  if (a.length <= 1) return [a];
  return a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map(p => [x, ...p]));
}

/**
 * Name the HMM's hidden states. Each state's mean feature vector (in raw units) is scored
 * against each regime, and the one-to-one assignment with the highest total score wins:
 *   TREND_UP   +mom          TREND_DOWN  −mom
 *   SQUEEZE    −(bwz + volz) (tightest bands, quietest volatility)
 *   CHOP       −|mom| − er   (no direction, inefficient path)
 * Returns labels[stateIndex] = regime name.
 */
export function labelStates(stateMeans) {
  const [MOM, , ER, BWZ, VOLZ] = [0, 1, 2, 3, 4];
  const score = (m, regime) => {
    switch (regime) {
      case "TREND_UP": return m[MOM];
      case "TREND_DOWN": return -m[MOM];
      case "SQUEEZE": return -(m[BWZ] + m[VOLZ]);
      case "CHOP": return -Math.abs(m[MOM]) - 2 * m[ER];
    }
  };
  let best = null, bestScore = -Infinity;
  for (const perm of permutations(REGIMES)) {
    const s = perm.reduce((acc, r, k) => acc + score(stateMeans[k], r), 0);
    if (s > bestScore) { bestScore = s; best = perm; }
  }
  return best;
}

/** Collapse state posteriors into regime probabilities. */
export function regimeProbs(post, labels) {
  const out = Object.fromEntries(REGIMES.map(r => [r, 0]));
  for (let k = 0; k < post.length; k++) out[labels[k]] += post[k];
  return out;
}

// ------------------------------------------------------------------ Half-Kelly
/**
 * Kelly fraction for a setup from its past closed trades (returns as fractions of notional).
 *   p = win rate, b = average win ÷ average loss, f* = p − (1 − p) / b, Half-Kelly = f* ÷ 2.
 * Both p and b are shrunk toward a break-even prior (p = 0.5, b = 1, i.e. f* = 0) worth
 * `priorN` trades, so a handful of lucky trades can't produce a large bet. f* is the fraction
 * of equity to put at risk; it is never negative (negative edge → no position).
 */
export function kelly(returns, { priorN = 10 } = {}) {
  const n = returns.length;
  const wins = returns.filter(r => r > 0), losses = returns.filter(r => r <= 0);
  const p = (wins.length + 0.5 * priorN) / (n + priorN);
  const avgWin = wins.length ? mean(wins) : 0, avgLoss = losses.length ? -mean(losses) : 0;
  const rawB = wins.length && losses.length && avgLoss > 0 ? avgWin / avgLoss : 1;
  const evidence = wins.length && losses.length ? n : 0;
  const b = (evidence * rawB + priorN * 1) / (evidence + priorN);
  const full = p - (1 - p) / b;
  return { n, winRate: n ? wins.length / n : null, p, b, avgWin, avgLoss, kelly: full, halfKelly: Math.max(0, full / 2) };
}

/**
 * SIZER. The risk budget for one position is min(Half-Kelly, maxRiskPct) of equity. Notional is
 * set so that a stop-out, after fees and modelled slippage, loses at most that budget:
 *   notional = equity × risk ÷ lossPerDollar, capped at `cap` (the ticker's sleeve × leverage),
 * where lossPerDollar = stop distance % + round-trip fees + entry/exit slippage + stop gap.
 */
export function positionSize(equity, riskFraction, lossPerDollar, cap = Infinity) {
  if (!(riskFraction > 0) || !(lossPerDollar > 0) || !(equity > 0)) return 0;
  return Math.min(cap, (equity * riskFraction) / lossPerDollar);
}

/** Modelled loss per $1 of notional if the stop is hit (stop distance + all costs). */
export function lossPerDollar(stopPct, c) {
  return stopPct + (2 * c.costBps + 2 * c.slippageBps + c.stopSlippageBps) / 1e4;
}

// ------------------------------------------------------------------ regime readings
/** Walk-forward HMM regime reading for every bar (independent of any positions). */
export function regimeReadings(bars, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const F = features(bars, c);
  const firstRow = F.findIndex(r => r);
  const readings = new Array(bars.length).fill(null), fits = [];
  if (firstRow < 0) return { readings, fits };
  let model = null, labels = null, sc = null, post = null, lastFit = -Infinity;
  for (let i = firstRow; i < bars.length; i++) {
    if (!F[i] || i - firstRow + 1 < c.minTrain) continue;
    if (i - lastFit >= c.refitEvery || !model) {
      const start = Math.max(firstRow, i - c.trainBars + 1);
      const rows = F.slice(start, i + 1).filter(Boolean);
      sc = scaler(rows);
      const X = rows.map(sc.apply);
      const res = fit(X, 4, { restarts: c.restarts, seed: c.seed + i, warm: model && model.D === X[0].length ? model : null });
      model = res.model;
      // label using raw-unit state means (undo the scaling)
      labels = labelStates(model.mu.map(m => m.map((v, d) => v * sc.sd[d] + sc.mu[d])));
      post = forward(model, X).alpha.at(-1);
      lastFit = i;
      fits.push({ bar: i, time: bars[i].time, ll: res.ll, iterations: res.iter, labels,
        states: model.mu.map((m, k) => ({ regime: labels[k], mean: Object.fromEntries(FEATURES.map((f, d) => [f, +(m[d] * sc.sd[d] + sc.mu[d]).toFixed(4)])),
          persistence: +model.A[k][k].toFixed(3) })) });
    } else {
      post = filterStep(model, post, sc.apply(F[i]));
    }
    const probs = regimeProbs(post, labels);
    const regime = REGIMES.reduce((a, b) => (probs[b] > probs[a] ? b : a));
    readings[i] = { time: bars[i].time, regime, confidence: probs[regime], probs };
  }
  return { readings, fits };
}

// ------------------------------------------------------------------ portfolio engine
/**
 * Walk-forward paper portfolio over several tickers ({SYM: bars}), at most one position per
 * ticker. Each bar: fill yesterday's decisions at the open (with fees and adverse slippage),
 * run resting stops, mark to market, update the guards, then decide for the next open.
 *
 * GUARD   daily loss shutdown (no new entries after equity falls dailyLossLimit in a day),
 *         kill switch (manual from `killFrom`, or automatic at maxDrawdownKill from the peak):
 *         flattens everything and blocks entries for good.
 * CHIEF   market monitor: a drop of macroDrop or more over macroBars bars of the market series
 *         (marketSymbol / marketBars) vetoes new entries for macroCooldown bars.
 * SIZER   see positionSize(). Entries whose stop or ATR is missing are rejected.
 * Every entry signal is logged as ACCEPTED, SKIPPED (Half-Kelly is 0: tracked as a zero-size
 * shadow trade) or VETOED (with the rule that blocked it); exits are logged too.
 */
export function runPortfolio(series, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const syms = Object.keys(series);
  const S = {};
  for (const s of syms) {
    const bars = series[s];
    const { readings, fits } = c.precomputed?.[s] ?? regimeReadings(bars, c);
    S[s] = { bars, readings, fits, idx: new Map(bars.map((b, i) => [b.time, i])), E: ema(bars.map(b => b.close), c.lookback),
      ATR: atr(bars, c.atrLen), pos: null, pending: null, lastSqueeze: -Infinity, lastClose: null };
  }
  const mkt = c.marketBars || (c.marketSymbol && series[c.marketSymbol]) || null;
  const mktIdx = mkt ? new Map(mkt.map((b, i) => [b.time, i])) : null;
  const times = [...new Set(syms.flatMap(s => series[s].map(b => b.time)))].sort();
  const fee = c.costBps / 1e4, slip = c.slippageBps / 1e4, gap = c.stopSlippageBps / 1e4;
  const sleeveFrac = 1 / syms.length;
  const trades = [], decisions = [], equityCurve = [], alerts = [];
  let equity = c.startEquity, peak = equity, killed = null, macroUntil = -1, dayKey = null, dayStart = equity;

  const mtm = () => equity + syms.reduce((a, s) => { const p = S[s].pos; return p ? a + p.notional * p.side * (S[s].lastClose / p.entry - 1) : a; }, 0);
  const closePos = (s, i, rawPx, reason, isStop) => {
    const st = S[s], pos = st.pos, bar = st.bars[i];
    const px = rawPx * (1 - pos.side * (slip + (isStop ? gap : 0)));
    const ret = pos.side * (px / pos.entry - 1) - 2 * fee;
    const pnl = pos.notional * ret;
    equity += pnl;
    trades.push({ symbol: s, setup: pos.setup, side: pos.side > 0 ? "long" : "short", entryTime: st.bars[pos.entryBar].time, exitTime: bar.time,
      entry: pos.entry, exit: px, bars: i - pos.entryBar, ret, notional: pos.notional, pnl, fees: pos.notional * 2 * fee,
      reason, confidence: pos.confidence, halfKelly: pos.halfKelly, riskBudget: pos.riskBudget, entryEquity: pos.entryEquity, shadow: pos.notional === 0 });
    if (!pos.shadow) decisions.push({ time: bar.time, symbol: s, type: "EXIT", status: "FILLED", reason, price: px, pnl });
    st.pos = null;
  };

  for (let ti = 0; ti < times.length; ti++) {
    const t = times[ti];
    // ---- A: fills, stops, marks
    for (const s of syms) {
      const st = S[s], i = st.idx.get(t);
      if (i === undefined) continue;
      const bar = st.bars[i];
      if (st.pending) {
        const pd = st.pending; st.pending = null;
        if (pd.type === "exit" && st.pos) closePos(s, i, bar.open, pd.reason, false);
        else if (pd.type === "enter" && !st.pos) {
          const entry = bar.open * (1 + pd.side * slip);
          const stopDist = c.stopAtr * pd.atr, stopPct = stopDist / bar.open;
          const k = kelly(trades.filter(x => x.setup === pd.setup).slice(-c.kellyWindow).map(x => x.ret), { priorN: c.kellyPriorN });
          const risk = Math.min(k.halfKelly, c.maxRiskPct);
          const eqNow = mtm();
          const warmup = c.tradeFrom && t < c.tradeFrom;
          const notional = warmup ? 0 : positionSize(eqNow, risk, lossPerDollar(stopPct, c), eqNow * sleeveFrac * c.maxLeverage);
          if (!(stopPct > 0) || !Number.isFinite(stopPct)) {
            decisions.push({ time: t, symbol: s, type: "ENTRY", setup: pd.setup, status: "VETOED", reason: "missing stop / risk assumptions" });
          } else {
            st.pos = { side: pd.side, setup: pd.setup, entry, entryBar: i, notional, confidence: pd.confidence, halfKelly: k.halfKelly,
              riskBudget: notional * lossPerDollar(stopPct, c), entryEquity: eqNow, stop: bar.open - pd.side * stopDist, best: bar.open, atr: pd.atr, shadow: notional === 0 };
            decisions.push({ time: t, symbol: s, type: "ENTRY", setup: pd.setup, side: pd.side > 0 ? "long" : "short", confidence: pd.confidence,
              status: notional > 0 ? "ACCEPTED" : "SKIPPED", reason: notional > 0 ? `risking ${(100 * st.pos.riskBudget / eqNow).toFixed(2)}% of equity at the stop (limit: Half-Kelly ${(k.halfKelly * 100).toFixed(2)}% capped at ${(c.maxRiskPct * 100).toFixed(2)}%, and the ticker's ${(100 * sleeveFrac * c.maxLeverage).toFixed(0)}% share of equity)`
                : warmup ? "warm-up period (before tradeFrom): tracked only" : "Half-Kelly is 0: no proven edge yet (shadow trade)",
              price: entry, stop: st.pos.stop, notional, riskBudget: st.pos.riskBudget, halfKelly: k.halfKelly, equity: eqNow });
          }
        }
      }
      if (st.pos && c.stopMode !== "close") {
        const p = st.pos, hit = p.side > 0 ? bar.low <= p.stop : bar.high >= p.stop;
        if (hit) closePos(s, i, p.side > 0 ? Math.min(bar.open, p.stop) : Math.max(bar.open, p.stop), "stop", true);
      }
      st.lastClose = bar.close;
    }
    // ---- guards
    const eq = mtm();
    const dk = t.slice(0, 10);
    if (dk !== dayKey) { dayStart = equityCurve.length ? equityCurve.at(-1).equity : c.startEquity; dayKey = dk; }
    peak = Math.max(peak, eq);
    const dailyHalt = eq / dayStart - 1 <= -c.dailyLossLimit;
    if (dailyHalt) alerts.push({ time: t, type: "DAILY_LOSS", detail: `equity ${((eq / dayStart - 1) * 100).toFixed(2)}% today` });
    if (!killed && c.killFrom && t >= c.killFrom) { killed = { time: t, reason: "manual kill switch" }; alerts.push({ time: t, type: "KILL_SWITCH", detail: killed.reason }); }
    if (!killed && eq <= peak * (1 - c.maxDrawdownKill)) { killed = { time: t, reason: `drawdown ${(100 * (1 - eq / peak)).toFixed(1)}% from peak` }; alerts.push({ time: t, type: "KILL_SWITCH", detail: killed.reason }); }
    const mi = mktIdx?.get(t);
    if (mi !== undefined && mi >= c.macroBars) {
      const r = mkt[mi].close / mkt[mi - c.macroBars].close - 1;
      if (r <= -c.macroDrop) { macroUntil = ti + c.macroCooldown; alerts.push({ time: t, type: "MARKET_DROP", detail: `market ${(r * 100).toFixed(2)}% over ${c.macroBars} bar(s)` }); }
    }
    equityCurve.push({ time: t, equity: eq });
    // ---- B: trailing stops and decisions for the next open
    const open = () => syms.filter(s => S[s].pos && !S[s].pos.shadow).length + syms.filter(s => S[s].pending?.type === "enter").length;
    for (const s of syms) {
      const st = S[s], i = st.idx.get(t);
      if (i === undefined) continue;
      const bar = st.bars[i], rd = st.readings[i];
      if (st.pos && st.ATR[i]) {
        const p = st.pos;
        if (p.side > 0) { p.best = Math.max(p.best, bar.close); p.stop = Math.max(p.stop, p.best - c.trailAtr * st.ATR[i]); }
        else { p.best = Math.min(p.best, bar.close); p.stop = Math.min(p.stop, p.best + c.trailAtr * st.ATR[i]); }
      }
      if (!rd) continue;
      if (rd.probs.SQUEEZE >= c.threshold) st.lastSqueeze = i;
      if (killed) { if (st.pos) st.pending = { type: "exit", reason: "kill switch" }; continue; }
      const d = decide(i, rd, { bars: st.bars, E: st.E, ATR: st.ATR, pos: st.pos, lastSqueeze: st.lastSqueeze, c });
      if (d?.type === "enter") {
        const veto = dailyHalt ? `daily loss limit (${(c.dailyLossLimit * 100).toFixed(1)}%) hit` : ti <= macroUntil ? "market drop alarm (CHIEF)"
          : open() >= c.maxPositions ? `max open positions (${c.maxPositions})` : null;
        if (veto) { decisions.push({ time: t, symbol: s, type: "ENTRY", setup: d.setup, confidence: d.confidence, status: "VETOED", reason: veto }); continue; }
      }
      st.pending = d;
    }
  }
  const perSymbol = Object.fromEntries(syms.map(s => [s, { readings: S[s].readings, fits: S[s].fits, openPosition: S[s].pos, nextAction: S[s].pending,
    lastReading: S[s].readings.at(-1), lastBar: S[s].bars.at(-1) }]));
  return { config: c, symbols: syms, perSymbol, trades, decisions, alerts, killed, equityCurve, equity: equityCurve.at(-1)?.equity ?? equity };
}

/**
 * Single-asset walk-forward run (the market monitor defaults to the asset itself). Returns the
 * readings, trades (including zero-size shadow trades), decisions, equity curve and the decision
 * on the last bar.
 */
export function run(bars, cfg = {}) {
  const sym = cfg.symbol ?? "ASSET";
  const r = runPortfolio({ [sym]: bars }, cfg.marketBars ? cfg : { marketSymbol: sym, ...cfg });
  const p = r.perSymbol[sym];
  return { config: r.config, closes: bars.map(b => b.close), readings: p.readings, fits: p.fits, trades: r.trades, decisions: r.decisions,
    alerts: r.alerts, killed: r.killed, equityCurve: r.equityCurve, equity: r.equity, openPosition: p.openPosition, nextAction: p.nextAction, lastReading: p.lastReading };
}

/** Trading rules for one bar. Returns {type:"enter"|"exit", ...} or null. */
export function decide(i, rd, { bars, E, ATR, pos, lastSqueeze, c }) {
  const bar = bars[i], p = rd.probs, thr = c.threshold;
  if (pos) {
    if (c.stopMode === "close" && (pos.side > 0 ? bar.close <= pos.stop : bar.close >= pos.stop)) return { type: "exit", reason: "stop" };
    if (i - pos.entryBar >= c.maxHold) return { type: "exit", reason: "max hold" };
    if (p.CHOP >= thr) return { type: "exit", reason: "chop" };
    if (pos.side > 0 && p.TREND_DOWN >= thr) return { type: "exit", reason: "regime flipped down" };
    if (pos.side < 0 && p.TREND_UP >= thr) return { type: "exit", reason: "regime flipped up" };
    return null;
  }
  if (!ATR[i]) return null;
  const base = { type: "enter", atr: ATR[i] };
  if (p.TREND_UP >= thr && bar.close > E[i]) return { ...base, side: 1, setup: "TREND_UP", confidence: p.TREND_UP };
  if (c.allowShort && p.TREND_DOWN >= thr && bar.close < E[i]) return { ...base, side: -1, setup: "TREND_DOWN", confidence: p.TREND_DOWN };
  if (i - lastSqueeze <= c.armBars && i >= c.lookback) {
    const prior = bars.slice(i - c.lookback, i);
    const hi = Math.max(...prior.map(b => b.high)), lo = Math.min(...prior.map(b => b.low));
    if (bar.close > hi) return { ...base, side: 1, setup: "SQUEEZE_BREAKOUT_UP", confidence: null };
    if (c.allowShort && bar.close < lo) return { ...base, side: -1, setup: "SQUEEZE_BREAKOUT_DOWN", confidence: null };
  }
  return null;
}

// ------------------------------------------------------------------ reporting
/** Performance summary for run() or runPortfolio() results. */
export function summarize(result, barsPerYear = 365) {
  const { trades, equityCurve, config } = result;
  const allReadings = result.readings ?? Object.values(result.perSymbol).flatMap(p => p.readings);
  const firstTime = allReadings.filter(Boolean).map(r => r.time).sort()[0];
  const start = firstTime ? equityCurve.findIndex(e => e.time >= firstTime) : -1;
  const eq = equityCurve.map(e => e.equity);
  const live = start >= 0 ? eq.slice(start) : eq;
  const rets = live.slice(1).map((v, i) => v / live[i] - 1);
  let peak = -Infinity, maxDD = 0;
  for (const v of live) { peak = Math.max(peak, v); maxDD = Math.max(maxDD, 1 - v / peak); }
  const sd = rets.length > 1 ? std(rets) : 0;
  const total = live.length ? live.at(-1) / live[0] - 1 : 0;
  const years = rets.length / barsPerYear;
  const real = trades.filter(t => !t.shadow);
  const bySetup = {};
  for (const t of trades) {
    const s = (bySetup[t.setup] ??= { trades: 0, sized: 0, wins: 0, pnl: 0, avgRet: 0 });
    s.trades++; if (!t.shadow) s.sized++; if (t.ret > 0) s.wins++; s.pnl += t.pnl; s.avgRet += t.ret;
  }
  for (const s of Object.values(bySetup)) { s.winRate = s.wins / s.trades; s.avgRet /= s.trades; }
  const time = Object.fromEntries(REGIMES.map(r => [r, 0]));
  let confident = 0, n = 0;
  for (const r of allReadings) if (r) { n++; time[r.regime]++; if (r.confidence >= config.threshold) confident++; }
  for (const r of REGIMES) time[r] = n ? time[r] / n : 0;
  const closes = result.closes, firstBar = start >= 0 && closes ? result.readings.findIndex(r => r) : -1;
  const entries = (result.decisions || []).filter(d => d.type === "ENTRY");
  const count = st => entries.filter(d => d.status === st).length;
  const vetoReasons = {};
  for (const d of entries) if (d.status === "VETOED") { const k = d.reason.replace(/ \(.*\)/, ""); vetoReasons[k] = (vetoReasons[k] || 0) + 1; }
  const wins = real.filter(t => t.ret > 0), losses = real.filter(t => t.ret <= 0);
  return {
    totalReturn: total,
    cagr: years > 0 ? (1 + total) ** (1 / years) - 1 : null,
    sharpe: sd > 0 ? (mean(rets) / sd) * Math.sqrt(barsPerYear) : null,
    maxDrawdown: maxDD,
    buyAndHold: firstBar >= 0 ? closes.at(-1) / closes[firstBar] - 1 : null,
    trades: trades.length, sizedTrades: real.length,
    winRate: real.length ? wins.length / real.length : null,
    avgWin: wins.length ? mean(wins.map(t => t.pnl)) : null, avgLoss: losses.length ? mean(losses.map(t => t.pnl)) : null,
    fees: real.reduce((a, t) => a + t.fees, 0),
    signals: { accepted: count("ACCEPTED"), skipped: count("SKIPPED"), vetoed: count("VETOED"), vetoReasons },
    killed: result.killed ?? null,
    bySetup, timeInRegime: time, confidentShare: n ? confident / n : 0,
  };
}

// ------------------------------------------------------------------ synthetic data
/**
 * Regime-switching price path for tests and offline demos. Returns bars plus the true regime
 * of each bar. Squeezes tend to resolve into a trend.
 */
export function synthetic(n = 1500, seed = 7) {
  const rand = rng(seed);
  const gauss = () => { let u = 0, v = 0; while (!u) u = rand(); while (!v) v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const spec = {
    TREND_UP: { drift: 0.006, vol: 0.018, len: [30, 80] },
    TREND_DOWN: { drift: -0.006, vol: 0.022, len: [25, 70] },
    CHOP: { drift: 0, vol: 0.025, len: [30, 90], revert: 0.15 },
    SQUEEZE: { drift: 0, vol: 0.005, len: [15, 40] },
  };
  const bars = [], truth = [];
  let price = 100, regime = "CHOP", left = 0, anchor = price, t0 = Date.UTC(2020, 0, 1);
  for (let i = 0; i < n; i++) {
    if (left <= 0) {
      const next = regime === "SQUEEZE" ? (rand() < 0.5 ? "TREND_UP" : "TREND_DOWN")
        : ["TREND_UP", "TREND_DOWN", "CHOP", "SQUEEZE"].filter(r => r !== regime)[Math.floor(rand() * 3)];
      regime = next; const [a, b] = spec[regime].len; left = a + Math.floor(rand() * (b - a)); anchor = price;
    }
    left--;
    const s = spec[regime];
    const open = price * Math.exp(gauss() * s.vol * 0.1);
    let r = s.drift + gauss() * s.vol;
    if (s.revert) r += -s.revert * Math.log(price / anchor);
    const close = open * Math.exp(r);
    const high = Math.max(open, close) * Math.exp(Math.abs(gauss()) * s.vol * 0.4);
    const low = Math.min(open, close) * Math.exp(-Math.abs(gauss()) * s.vol * 0.4);
    bars.push({ time: new Date(t0 + i * 864e5).toISOString(), open, high, low, close });
    truth.push(regime);
    price = close;
  }
  return { bars, truth };
}
