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
  costBps: 10,          // fees + slippage per side
  allowShort: true,
  maxLeverage: 1,       // notional cap as a multiple of equity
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
 * Position size. Half-Kelly gives the fraction of equity to risk; the stop distance turns
 * that into notional: notional = equity × halfKelly ÷ stop%, capped at maxLeverage × equity.
 */
export function positionSize(equity, halfKelly, stopPct, maxLeverage = 1) {
  if (!(halfKelly > 0) || !(stopPct > 0)) return 0;
  return Math.min(equity * maxLeverage, (equity * halfKelly) / stopPct);
}

// ------------------------------------------------------------------ engine
/**
 * Walk-forward run over `bars` ({time, open, high, low, close}). Returns per-bar regime
 * readings, every trade (including zero-size "shadow" trades taken while Kelly says 0, so the
 * setup's statistics keep updating), the equity curve, and the decision on the last bar.
 */
export function run(bars, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const F = features(bars, c), E = ema(bars.map(b => b.close), c.lookback), ATR = atr(bars, c.atrLen);
  const firstRow = F.findIndex(r => r);
  const readings = new Array(bars.length).fill(null);
  const trades = [], equityCurve = [];
  const fits = [];
  let model = null, labels = null, sc = null, post = null, lastFit = -Infinity;
  let equity = c.startEquity, pos = null, pending = null, lastSqueeze = -Infinity;
  const costRate = c.costBps / 1e4;

  const closePos = (i, price, reason) => {
    const gross = pos.side * (price / pos.entry - 1);
    const ret = gross - 2 * costRate;
    const pnl = pos.notional * ret;
    equity += pnl;
    trades.push({ setup: pos.setup, side: pos.side > 0 ? "long" : "short", entryTime: bars[pos.entryBar].time, exitTime: bars[i].time,
      entry: pos.entry, exit: price, bars: i - pos.entryBar, ret, notional: pos.notional, pnl, reason, confidence: pos.confidence,
      halfKelly: pos.halfKelly, shadow: pos.notional === 0 });
    pos = null;
  };

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];

    // 1) execute yesterday's decision at today's open
    if (pending) {
      if (pending.type === "exit" && pos) closePos(i, bar.open, pending.reason);
      else if (pending.type === "enter" && !pos) {
        const stopDist = c.stopAtr * pending.atr;
        const stopPct = stopDist / bar.open;
        const hist = trades.filter(t => t.setup === pending.setup).slice(-c.kellyWindow).map(t => t.ret);
        const k = kelly(hist, { priorN: c.kellyPriorN });
        const notional = positionSize(equity, k.halfKelly, stopPct, c.maxLeverage);
        pos = { side: pending.side, setup: pending.setup, entry: bar.open, entryBar: i, notional, confidence: pending.confidence,
          halfKelly: k.halfKelly, entryEquity: equity, stop: bar.open - pending.side * stopDist, best: bar.open, atr: pending.atr };
      }
      pending = null;
    }

    // 2) intrabar stop (gap-through fills at the open)
    if (pos && c.stopMode !== "close") {
      const hit = pos.side > 0 ? bar.low <= pos.stop : bar.high >= pos.stop;
      if (hit) {
        const px = pos.side > 0 ? Math.min(bar.open, pos.stop) : Math.max(bar.open, pos.stop);
        closePos(i, px, "stop");
      }
    }

    // 3) regime reading at this bar's close
    if (F[i] && i - firstRow + 1 >= c.minTrain) {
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
        fits.push({ bar: i, time: bar.time, ll: res.ll, iterations: res.iter, labels,
          states: model.mu.map((m, k) => ({ regime: labels[k], mean: Object.fromEntries(FEATURES.map((f, d) => [f, +(m[d] * sc.sd[d] + sc.mu[d]).toFixed(4)])),
            persistence: +model.A[k][k].toFixed(3) })) });
      } else {
        post = filterStep(model, post, sc.apply(F[i]));
      }
      const probs = regimeProbs(post, labels);
      const regime = REGIMES.reduce((a, b) => (probs[b] > probs[a] ? b : a));
      readings[i] = { time: bar.time, regime, confidence: probs[regime], probs };
      if (probs.SQUEEZE >= c.threshold) lastSqueeze = i;
    }

    // 4) trailing stop update (after the close)
    if (pos && ATR[i]) {
      if (pos.side > 0) { pos.best = Math.max(pos.best, bar.close); pos.stop = Math.max(pos.stop, pos.best - c.trailAtr * ATR[i]); }
      else { pos.best = Math.min(pos.best, bar.close); pos.stop = Math.min(pos.stop, pos.best + c.trailAtr * ATR[i]); }
    }

    // 5) decide for the next open
    const rd = readings[i];
    if (rd && i < bars.length) {
      pending = decide(i, rd, { bars, E, ATR, pos, lastSqueeze, c });
    }

    const mtm = pos ? pos.notional * pos.side * (bar.close / pos.entry - 1) : 0;
    equityCurve.push({ time: bar.time, equity: equity + mtm });
  }

  return { config: c, closes: bars.map(b => b.close), readings, trades, equityCurve, fits, equity, openPosition: pos, nextAction: pending, lastReading: readings.at(-1) };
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
export function summarize(result, barsPerYear = 365) {
  const { trades, equityCurve, readings, config } = result;
  const eq = equityCurve.map(e => e.equity);
  const start = readings.findIndex(r => r);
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
  for (const r of readings) if (r) { n++; time[r.regime]++; if (r.confidence >= config.threshold) confident++; }
  for (const r of REGIMES) time[r] = n ? time[r] / n : 0;
  const closes = result.closes;
  return {
    totalReturn: total,
    cagr: years > 0 ? (1 + total) ** (1 / years) - 1 : null,
    sharpe: sd > 0 ? (mean(rets) / sd) * Math.sqrt(barsPerYear) : null,
    maxDrawdown: maxDD,
    buyAndHold: closes && start >= 0 ? closes.at(-1) / closes[start] - 1 : null,
    trades: trades.length, sizedTrades: real.length,
    winRate: real.length ? real.filter(t => t.ret > 0).length / real.length : null,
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
