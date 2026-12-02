/**
 * Gaussian hidden Markov model with diagonal covariances, trained by Baum–Welch (EM).
 * Pure JS, no dependencies. Forward/backward passes use per-step scaling so long series
 * don't underflow.
 *
 * Model: { K, D, pi[K], A[K][K], mu[K][D], vars[K][D] }
 */

const LOG_2PI = Math.log(2 * Math.PI);

/** Small deterministic PRNG (mulberry32) so fits are reproducible. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** log N(x | mu, diag(vars)) */
export function logGauss(x, mu, vars) {
  let s = 0;
  for (let d = 0; d < x.length; d++) {
    const diff = x[d] - mu[d];
    s += LOG_2PI + Math.log(vars[d]) + (diff * diff) / vars[d];
  }
  return -0.5 * s;
}

/** Emission matrix B[t][k] scaled per row, plus the per-row log scale. */
function emissions(model, X) {
  const { K } = model, T = X.length;
  const B = new Array(T), logScale = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    const row = new Float64Array(K);
    let mx = -Infinity;
    for (let k = 0; k < K; k++) { row[k] = logGauss(X[t], model.mu[k], model.vars[k]); if (row[k] > mx) mx = row[k]; }
    for (let k = 0; k < K; k++) row[k] = Math.exp(row[k] - mx);
    B[t] = row; logScale[t] = mx;
  }
  return { B, logScale };
}

/**
 * Forward pass. Returns filtered posteriors alpha[t][k] = P(state_t = k | x_1..t)
 * (uses no future data) and the log-likelihood.
 */
export function forward(model, X, em = emissions(model, X)) {
  const { K, pi, A } = model, { B, logScale } = em, T = X.length;
  const alpha = new Array(T), c = new Float64Array(T);
  let ll = 0;
  for (let t = 0; t < T; t++) {
    const a = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      let p;
      if (t === 0) p = pi[k];
      else { p = 0; const prev = alpha[t - 1]; for (let j = 0; j < K; j++) p += prev[j] * A[j][k]; }
      a[k] = p * B[t][k];
    }
    let s = 0; for (let k = 0; k < K; k++) s += a[k];
    if (!(s > 0)) { a.fill(1 / K); s = 1e-300; } else for (let k = 0; k < K; k++) a[k] /= s;
    c[t] = s; alpha[t] = a; ll += Math.log(s) + logScale[t];
  }
  return { alpha, c, ll };
}

/** One online filter step: prior posterior + new observation → new posterior. */
export function filterStep(model, prev, x) {
  const { K, A, pi } = model;
  const logs = new Float64Array(K);
  let mx = -Infinity;
  for (let k = 0; k < K; k++) { logs[k] = logGauss(x, model.mu[k], model.vars[k]); if (logs[k] > mx) mx = logs[k]; }
  const out = new Float64Array(K);
  let s = 0;
  for (let k = 0; k < K; k++) {
    let p = 0;
    if (!prev) p = pi[k]; else for (let j = 0; j < K; j++) p += prev[j] * A[j][k];
    out[k] = p * Math.exp(logs[k] - mx); s += out[k];
  }
  for (let k = 0; k < K; k++) out[k] = s > 0 ? out[k] / s : 1 / K;
  return out;
}

/** Smoothed posteriors gamma (uses the whole series; for training only). */
function backward(model, em, c) {
  const { K, A } = model, { B } = em, T = B.length;
  const beta = new Array(T);
  beta[T - 1] = new Float64Array(K).fill(1);
  for (let t = T - 2; t >= 0; t--) {
    const b = new Float64Array(K);
    for (let i = 0; i < K; i++) {
      let s = 0;
      for (let j = 0; j < K; j++) s += A[i][j] * B[t + 1][j] * beta[t + 1][j];
      b[i] = s / c[t + 1];
    }
    beta[t] = b;
  }
  return beta;
}

/** k-means++ seeding + a few Lloyd iterations, used to initialise the means. */
function kmeans(X, K, rand, iters = 15) {
  const T = X.length, D = X[0].length;
  const d2 = (a, b) => { let s = 0; for (let i = 0; i < D; i++) s += (a[i] - b[i]) ** 2; return s; };
  const cent = [X[Math.floor(rand() * T)].slice()];
  while (cent.length < K) {
    const dist = X.map(x => Math.min(...cent.map(cn => d2(x, cn))));
    const tot = dist.reduce((a, b) => a + b, 0);
    let r = rand() * tot, idx = 0;
    while (idx < T - 1 && (r -= dist[idx]) > 0) idx++;
    cent.push(X[idx].slice());
  }
  const assign = new Int32Array(T);
  for (let it = 0; it < iters; it++) {
    for (let t = 0; t < T; t++) {
      let best = 0, bd = Infinity;
      for (let k = 0; k < K; k++) { const v = d2(X[t], cent[k]); if (v < bd) { bd = v; best = k; } }
      assign[t] = best;
    }
    const sum = Array.from({ length: K }, () => new Float64Array(D)), n = new Float64Array(K);
    for (let t = 0; t < T; t++) { n[assign[t]]++; for (let d = 0; d < D; d++) sum[assign[t]][d] += X[t][d]; }
    for (let k = 0; k < K; k++) if (n[k] > 0) for (let d = 0; d < D; d++) cent[k][d] = sum[k][d] / n[k];
  }
  return { cent, assign };
}

function initModel(X, K, rand, varFloor) {
  const D = X[0].length, { cent, assign } = kmeans(X, K, rand);
  const vars = Array.from({ length: K }, () => new Array(D).fill(0)), n = new Float64Array(K);
  for (let t = 0; t < X.length; t++) { const k = assign[t]; n[k]++; for (let d = 0; d < D; d++) vars[k][d] += (X[t][d] - cent[k][d]) ** 2; }
  for (let k = 0; k < K; k++) for (let d = 0; d < D; d++) vars[k][d] = Math.max(n[k] > 1 ? vars[k][d] / n[k] : 1, varFloor);
  const A = Array.from({ length: K }, (_, i) => Array.from({ length: K }, (_, j) => (i === j ? 0.9 : 0.1 / (K - 1))));
  return { K, D, pi: new Array(K).fill(1 / K), A, mu: cent.map(c => Array.from(c)), vars };
}

/**
 * Baum–Welch. `sticky` adds pseudo-counts to the transition diagonal so regimes persist
 * (a common fix for HMMs that otherwise flip state every few bars).
 */
export function fitOnce(X, K, { seed = 1, maxIter = 100, tol = 1e-4, varFloor = 1e-3, sticky = 5, init = null } = {}) {
  const T = X.length, D = X[0].length;
  let model = init ? structuredClone(init) : initModel(X, K, rng(seed), varFloor);
  let prevLL = -Infinity, ll = -Infinity, iter = 0;
  for (; iter < maxIter; iter++) {
    const em = emissions(model, X);
    const f = forward(model, X, em);
    ll = f.ll;
    const beta = backward(model, em, f.c);
    const gamma = f.alpha.map((a, t) => { const g = new Float64Array(K); let s = 0; for (let k = 0; k < K; k++) { g[k] = a[k] * beta[t][k]; s += g[k]; } for (let k = 0; k < K; k++) g[k] /= s || 1; return g; });
    // transitions
    const xi = Array.from({ length: K }, (_, i) => Array.from({ length: K }, (_, j) => (i === j ? sticky : 0) + 1e-2));
    for (let t = 0; t < T - 1; t++) {
      const a = f.alpha[t], bn = em.B[t + 1], be = beta[t + 1], cn = f.c[t + 1];
      for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) xi[i][j] += (a[i] * model.A[i][j] * bn[j] * be[j]) / cn;
    }
    const A = xi.map(row => { const s = row.reduce((x, y) => x + y, 0); return row.map(v => v / s); });
    // emissions
    const mu = [], vars = [], nk = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      const m = new Array(D).fill(0);
      for (let t = 0; t < T; t++) { nk[k] += gamma[t][k]; for (let d = 0; d < D; d++) m[d] += gamma[t][k] * X[t][d]; }
      for (let d = 0; d < D; d++) m[d] = nk[k] > 1e-9 ? m[d] / nk[k] : model.mu[k][d];
      const v = new Array(D).fill(0);
      for (let t = 0; t < T; t++) for (let d = 0; d < D; d++) v[d] += gamma[t][k] * (X[t][d] - m[d]) ** 2;
      for (let d = 0; d < D; d++) v[d] = Math.max(nk[k] > 1e-9 ? v[d] / nk[k] : model.vars[k][d], varFloor);
      mu.push(m); vars.push(v);
    }
    const pi = Array.from(gamma[0], g => Math.max(g, 1e-6));
    const ps = pi.reduce((a, b) => a + b, 0);
    model = { K, D, pi: pi.map(p => p / ps), A, mu, vars };
    if (Math.abs(ll - prevLL) < tol * Math.max(1, Math.abs(ll))) break;
    prevLL = ll;
  }
  ll = forward(model, X).ll;
  return { model, ll, iter };
}

/** Several random restarts (plus an optional warm start); keeps the best log-likelihood. */
export function fit(X, K = 4, { restarts = 4, seed = 1, warm = null, ...opts } = {}) {
  let best = null;
  const tries = [];
  if (warm) tries.push({ init: warm });
  for (let r = 0; r < restarts; r++) tries.push({ seed: seed + r * 7919 });
  for (const t of tries) {
    const res = fitOnce(X, K, { ...opts, ...t });
    if (Number.isFinite(res.ll) && (!best || res.ll > best.ll)) best = res;
  }
  return best;
}
