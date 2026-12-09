#!/usr/bin/env node
/**
 * HMM regime bot — PAPER stock account. PAPER TRADING ONLY: no broker, no login, no real orders.
 *
 * Each run fetches daily bars (Yahoo Finance chart API, split-adjusted), runs the walk-forward
 * HMM portfolio engine across all tickers (one position per ticker, long-only), and keeps a
 * forward paper account in paper/:
 *   paper/account.json   start date, starting balance, kill switch
 *   paper/ledger.jsonl   every new decision (ACCEPTED / SKIPPED / VETOED / EXIT) and alert, appended
 *   paper/report.json    full state of the latest run
 * The account only trades bars after the day it was created; earlier history is used to train
 * the HMM and to build each setup's Half-Kelly statistics (as zero-size shadow trades).
 *
 * Rules (see scripts/hmm/bot.mjs):
 *   regime ≥ 80% confidence to enter;  SIZER  min(Half-Kelly, 1%) of equity at risk per position;
 *   GUARD  3% daily loss shutdown, kill switch (manual --kill, or automatic at a 20% drawdown);
 *   CHIEF  SPY down ≥ 2.5% in a day vetoes new entries for 3 days.
 *
 *   node scripts/hmm-stocks.mjs                        # update the paper account
 *   node scripts/hmm-stocks.mjs --tickers SPY,QQQ --balance 10000
 *   node scripts/hmm-stocks.mjs --csv-dir data/        # offline: data/SPY.csv, ...
 *   node scripts/hmm-stocks.mjs --kill                 # emergency stop: flatten and stop trading
 */
import { parseArgs } from "node:util";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { runPortfolio, regimeReadings, summarize, DEFAULTS } from "./hmm/bot.mjs";
import { parseCsv } from "./hmm-bot.mjs";

export const DEFAULT_TICKERS = ["SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA"];
export const STOCK_CONFIG = { allowShort: false, costBps: 2, slippageBps: 5, stopSlippageBps: 25, stopMode: "intrabar" };
export const MARKET = "SPY";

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

const nextDay = d => new Date(Date.parse(d.slice(0, 10)) + 864e5).toISOString().slice(0, 10);

/** Positions, pending orders and today's events from a portfolio run. */
export function accountView(res) {
  const positions = [], next = [];
  for (const s of res.symbols) {
    const p = res.perSymbol[s], last = p.lastBar;
    if (p.openPosition && !p.openPosition.shadow) {
      const o = p.openPosition;
      positions.push({ symbol: s, setup: o.setup, entry: o.entry, stop: o.stop, notional: o.notional,
        close: last.close, unrealized: o.notional * (last.close / o.entry - 1), riskBudget: o.riskBudget });
    }
    if (p.nextAction) next.push({ symbol: s, ...p.nextAction });
  }
  return { positions, next };
}

async function main() {
  const { values: o } = parseArgs({ options: {
    tickers: { type: "string" }, "csv-dir": { type: "string" }, dir: { type: "string", default: "paper" },
    balance: { type: "string", default: "10000" }, threshold: { type: "string", default: String(DEFAULTS.threshold) },
    kill: { type: "boolean", default: false },
  } });
  const tickers = (o.tickers ? o.tickers.split(",") : DEFAULT_TICKERS).map(s => s.trim().toUpperCase()).filter(Boolean);
  const load = sym => (o["csv-dir"] ? readFile(path.join(o["csv-dir"], `${sym}.csv`), "utf8").then(parseCsv) : yahooBars(sym));

  const series = {}, errors = [];
  for (const sym of new Set([...tickers, MARKET])) {
    try {
      const bars = await load(sym);
      if (bars.length < 450) throw new Error(`only ${bars.length} bars`);
      series[sym] = bars;
    } catch (e) { errors.push({ symbol: sym, error: e.message }); }
  }
  const traded = Object.fromEntries(tickers.filter(t => series[t]).map(t => [t, series[t]]));
  if (!Object.keys(traded).length) { console.error("No price data.", errors); process.exit(1); }
  const lastDate = Object.values(traded).map(b => b.at(-1).time).sort().at(-1);

  // ---- paper account
  await mkdir(o.dir, { recursive: true });
  const accPath = path.join(o.dir, "account.json");
  let acc = existsSync(accPath) ? JSON.parse(await readFile(accPath, "utf8")) : null;
  if (!acc) {
    acc = { created: new Date().toISOString(), tradeFrom: nextDay(lastDate), startEquity: +o.balance, tickers, killFrom: null, lastLogged: lastDate };
    console.log(`New paper account: $${acc.startEquity.toLocaleString()} starting balance, trading from ${acc.tradeFrom}.`);
  }
  if (o.kill && !acc.killFrom) { acc.killFrom = lastDate; console.log(`KILL SWITCH set from ${lastDate}: positions close at the next open, no new entries.`); }

  const cfg = { ...STOCK_CONFIG, threshold: +o.threshold, startEquity: acc.startEquity, marketBars: series[MARKET] ?? null };
  const pre = Object.fromEntries(Object.entries(traded).map(([s, b]) => [s, regimeReadings(b, cfg)]));
  const paper = runPortfolio(traded, { ...cfg, precomputed: pre, tradeFrom: acc.tradeFrom, killFrom: acc.killFrom });
  const backtest = runPortfolio(traded, { ...cfg, precomputed: pre });
  const ps = summarize(paper, 252), bs = summarize(backtest, 252);
  const view = accountView(paper);

  // ---- ledger: append what is new since the last run
  const isNew = e => e.time > acc.lastLogged && e.time >= acc.tradeFrom;
  const fresh = [...paper.decisions.filter(isNew), ...paper.alerts.filter(isNew).map(a => ({ ...a, type: "ALERT", alert: a.type }))];
  if (fresh.length) await appendFile(path.join(o.dir, "ledger.jsonl"), fresh.map(e => JSON.stringify({ ...e, label: "SIMULATED" })).join("\n") + "\n");
  acc.lastLogged = lastDate;
  await writeFile(accPath, JSON.stringify(acc, null, 1));

  // ---- print
  const pct = x => (x == null ? "–" : `${(x * 100).toFixed(1)}%`), usd = x => `$${x.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  console.log(`\n=== PAPER TRADING — NO REAL ORDERS, NO REAL RETURNS ===`);
  console.log(`As of ${lastDate} · account started ${acc.tradeFrom} · ${tickers.length} tickers · market monitor ${MARKET}`);
  const eq = paper.equity;
  console.log(`Paper equity ${usd(eq)} (${pct(eq / acc.startEquity - 1)} since start)${paper.killed ? `  ·  KILLED: ${paper.killed.reason}` : ""}`);
  console.log("\nTicker  Regime      Conf   Status");
  for (const s of Object.keys(traded)) {
    const r = paper.perSymbol[s].lastReading, pos = view.positions.find(p => p.symbol === s), nx = view.next.find(n => n.symbol === s);
    const status = pos ? `LONG since ${pos.entry.toFixed(2)}, stop ${pos.stop.toFixed(2)}, ${usd(pos.notional)} (${pct(pos.unrealized / pos.notional)})` : "flat";
    const nxt = nx ? `  →  next open: ${nx.type === "exit" ? `SELL (${nx.reason})` : `BUY ${nx.setup}`}` : "";
    console.log(`${s.padEnd(7)} ${(r?.regime ?? "–").padEnd(10)} ${pct(r?.confidence).padStart(6)}  ${status}${nxt}`);
  }
  const today = paper.decisions.filter(d => d.time === lastDate), alertsToday = paper.alerts.filter(a => a.time === lastDate);
  for (const a of alertsToday) console.log(`  ALERT ${a.type}: ${a.detail}`);
  for (const d of today) console.log(`  ${d.type} ${d.symbol} ${d.status}${d.reason ? `: ${d.reason}` : ""}`);
  console.log(`\nBacktest of the same rules over the full history (SIMULATED): return ${pct(bs.totalReturn)}, CAGR ${pct(bs.cagr)}, max drawdown ${pct(bs.maxDrawdown)}, ` +
    `${bs.sizedTrades} sized trades, win rate ${pct(bs.winRate)}; signals ${bs.signals.accepted} accepted / ${bs.signals.skipped} skipped / ${bs.signals.vetoed} vetoed`);
  if (Object.keys(bs.signals.vetoReasons).length) console.log(`  vetoes: ${Object.entries(bs.signals.vetoReasons).map(([k, v]) => `${k} ×${v}`).join(", ")}`);
  for (const e of errors) console.log(`  data error ${e.symbol}: ${e.error}`);

  await writeFile(path.join(o.dir, "report.json"), JSON.stringify({ label: "PAPER TRADING — SIMULATED", asOf: lastDate, account: acc, equity: eq,
    killed: paper.killed, positions: view.positions, nextActions: view.next, paperSummary: ps, backtestSummary: bs,
    lastReadings: Object.fromEntries(Object.keys(traded).map(s => [s, paper.perSymbol[s].lastReading])),
    equityCurve: paper.equityCurve.filter(e => e.time >= acc.tradeFrom), decisions: paper.decisions.filter(d => d.time >= acc.tradeFrom), alerts: paper.alerts.slice(-50), errors }, null, 1));
  console.log(`\nLedger: ${path.join(o.dir, "ledger.jsonl")} (${fresh.length} new entries) · report: ${path.join(o.dir, "report.json")}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
