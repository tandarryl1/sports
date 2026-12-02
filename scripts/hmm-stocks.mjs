#!/usr/bin/env node
/**
 * Daily stock plan for the HMM regime bot (long-only, for Robinhood).
 *
 * For each ticker: fetch daily bars (Yahoo Finance chart API, split-adjusted), drop today's bar if
 * the session is still open, run the walk-forward HMM engine, and turn its state into an order
 * plan for the next session:
 *   BUY   a fresh TREND_UP or SQUEEZE breakout entry, ≥ 80% confidence, Half-Kelly weight > 0
 *   HOLD  the bot is in a trade; keep it and move the stop to `stop`
 *   SELL  exit (CHOP, regime flipped down, stop crossed on the close, or max hold)
 *   SKIP  an entry signal whose setup has no proven edge yet (Half-Kelly = 0): tracked, not traded
 *   FLAT  nothing to do
 * `weight` is the fraction of the ticker's capital sleeve to hold.
 * Robinhood can't short stocks, so TREND_DOWN means "be in cash".
 *
 *   node scripts/hmm-stocks.mjs                       # default tickers, writes robinhood/plan.json
 *   node scripts/hmm-stocks.mjs --tickers SPY,QQQ --out plan.json
 *   node scripts/hmm-stocks.mjs --csv-dir data/       # offline: data/SPY.csv, data/QQQ.csv, ...
 *   node scripts/hmm-stocks.mjs --stop-mode intrabar  # when real stop orders rest at the broker (--whole-shares)
 */
import { parseArgs } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { run, summarize, kelly, positionSize, DEFAULTS } from "./hmm/bot.mjs";
import { parseCsv } from "./hmm-bot.mjs";

export const DEFAULT_TICKERS = ["SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA"];
export const STOCK_CONFIG = { allowShort: false, costBps: 5, stopMode: "close" };

/** Parse a Yahoo chart response into closed daily bars. */
export function parseYahoo(json, now = Date.now()) {
  const r = json?.chart?.result?.[0];
  if (!r?.timestamp) throw new Error(json?.chart?.error?.description || "no data");
  const q = r.indicators.quote[0], bars = [];
  r.timestamp.forEach((t, i) => {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if ([o, h, l, c].every(v => v > 0)) bars.push({ time: new Date(t * 1000).toISOString().slice(0, 10), ts: t, open: o, high: h, low: l, close: c });
  });
  // drop the bar of a session that hasn't closed yet
  const reg = r.meta?.currentTradingPeriod?.regular;
  if (reg && bars.length && bars.at(-1).ts >= reg.start && now / 1000 < reg.end) bars.pop();
  return bars.map(({ ts, ...b }) => b);
}

async function yahooBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=10y&interval=1d&includePrePost=false`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (res.ok) return parseYahoo(await res.json());
    if (attempt >= 2) throw new Error(`Yahoo ${symbol}: HTTP ${res.status}`);
    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
  }
}

/** Turn an engine run into tomorrow's instruction for one ticker. */
export function planFor(symbol, res, bars) {
  const c = res.config, last = res.lastReading, bar = bars.at(-1), na = res.nextAction, pos = res.openPosition;
  const base = { symbol, asOf: bar.time, close: bar.close, regime: last?.regime ?? null, confidence: last?.confidence ?? null, probs: last?.probs ?? null };
  if (!last) return { ...base, action: "FLAT", weight: 0, reason: "not enough history" };
  if (na?.type === "exit") return { ...base, action: "SELL", weight: 0, reason: na.reason, setup: pos?.setup, shadow: pos?.notional === 0 };
  if (na?.type === "enter") {
    const hist = res.trades.filter(t => t.setup === na.setup).slice(-c.kellyWindow).map(t => t.ret);
    const k = kelly(hist, { priorN: c.kellyPriorN });
    const stop = bar.close - c.stopAtr * na.atr;
    const weight = positionSize(1, k.halfKelly, (bar.close - stop) / bar.close, c.maxLeverage);
    return { ...base, action: weight > 0 ? "BUY" : "SKIP", weight, stop, setup: na.setup, signalConfidence: na.confidence,
      kelly: { trades: k.n, winRate: k.winRate, payoff: k.b, fullKelly: k.kelly, halfKelly: k.halfKelly },
      reason: weight > 0 ? `${na.setup} signal` : `${na.setup} signal, but Half-Kelly is 0 (no proven edge yet)` };
  }
  if (pos) {
    const weight = pos.entryEquity > 0 ? pos.notional / pos.entryEquity : 0;
    return { ...base, action: weight > 0 ? "HOLD" : "FLAT", weight, stop: pos.stop, setup: pos.setup, entry: pos.entry,
      entryDate: bars[pos.entryBar].time, reason: weight > 0 ? "in trade" : "shadow trade (not sized)" };
  }
  return { ...base, action: "FLAT", weight: 0, reason: last.confidence < c.threshold ? "no regime ≥ threshold" : `${last.regime}: no entry` };
}

async function main() {
  const { values: o } = parseArgs({ options: {
    tickers: { type: "string" }, out: { type: "string", default: "robinhood/plan.json" }, "csv-dir": { type: "string" },
    threshold: { type: "string", default: String(DEFAULTS.threshold) }, "stop-mode": { type: "string", default: STOCK_CONFIG.stopMode },
  } });
  const tickers = (o.tickers ? o.tickers.split(",") : DEFAULT_TICKERS).map(s => s.trim().toUpperCase()).filter(Boolean);
  const cfg = { ...STOCK_CONFIG, threshold: +o.threshold, stopMode: o["stop-mode"] };
  const plans = [], errors = [];
  for (const sym of tickers) {
    try {
      const bars = o["csv-dir"] ? parseCsv(await readFile(path.join(o["csv-dir"], `${sym}.csv`), "utf8")) : await yahooBars(sym);
      if (bars.length < 450) throw new Error(`only ${bars.length} bars`);
      const res = run(bars, cfg);
      const s = summarize(res, 252);
      plans.push({ ...planFor(sym, res, bars), backtest: { totalReturn: s.totalReturn, buyAndHold: s.buyAndHold, cagr: s.cagr, sharpe: s.sharpe,
        maxDrawdown: s.maxDrawdown, trades: s.trades, sizedTrades: s.sizedTrades, winRate: s.winRate } });
    } catch (e) { errors.push({ symbol: sym, error: e.message }); }
  }
  const pct = x => (x == null ? "–" : `${(x * 100).toFixed(0)}%`);
  console.log("Ticker  As of       Regime      Conf  Action  Weight  Stop      Backtest (B&H)    Reason");
  for (const p of plans) console.log(`${p.symbol.padEnd(7)} ${p.asOf}  ${(p.regime ?? "–").padEnd(10)} ${pct(p.confidence).padStart(5)}  ${p.action.padEnd(6)} ${pct(p.weight).padStart(6)}  ${p.stop ? p.stop.toFixed(2).padStart(8) : "       –"}  ${pct(p.backtest.totalReturn).padStart(6)} (${pct(p.backtest.buyAndHold)})`.padEnd(88) + `  ${p.reason}`);
  for (const e of errors) console.log(`${e.symbol.padEnd(7)} ERROR ${e.error}`);
  await mkdir(path.dirname(o.out) || ".", { recursive: true });
  await writeFile(o.out, JSON.stringify({ generated: new Date().toISOString(), config: cfg, plans, errors }, null, 1));
  console.log(`\nWrote ${o.out}`);
  if (!plans.length) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
