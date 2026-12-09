#!/usr/bin/env node
/**
 * HMM regime trading bot. PAPER TRADING ONLY: it never places orders.
 *
 * A 4-state Gaussian hidden Markov model reads the market as TREND_UP, TREND_DOWN, CHOP or
 * SQUEEZE. A regime can only trigger a trade when the model is ≥ 80% confident in it, and every
 * position is sized with Half-Kelly from that setup's own trade history. See scripts/hmm/bot.mjs.
 *
 *   node scripts/hmm-bot.mjs                         # today's regime + what the bot would do next (BTC-USD daily)
 *   node scripts/hmm-bot.mjs --mode backtest         # walk-forward backtest over the history
 *   node scripts/hmm-bot.mjs --csv prices.csv        # your own data: time,open,high,low,close[,volume]
 *   node scripts/hmm-bot.mjs --synthetic             # offline demo on a simulated regime-switching market
 *
 * Options: --symbol BTC-USD  --granularity 86400 (60, 300, 900, 3600, 21600, 86400 seconds)
 *          --bars 2000  --threshold 0.8  --equity 10000  --cost-bps 10  --max-leverage 1
 *          --max-risk 0.01 (SIZER: max equity loss per trade)  --daily-loss 0.03 (GUARD)
 *          --macro-drop 0.025 (CHIEF: market drop per bar that vetoes entries)  --no-short  --out report.json
 */
import { parseArgs } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { run, summarize, synthetic, REGIMES } from "./hmm/bot.mjs";

/** Coinbase Exchange public candles, newest-first pages of up to 300; returned oldest first. */
export async function coinbaseBars(symbol, granularity, count) {
  const out = new Map();
  let end = Math.floor(Date.now() / 1000);
  while (out.size < count) {
    const start = end - granularity * 300;
    const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=${granularity}` +
      `&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
    const res = await fetch(url, { headers: { "User-Agent": "hmm-regime-bot" } });
    if (!res.ok) throw new Error(`Coinbase ${res.status}: ${await res.text()}`);
    const rows = await res.json();
    if (!rows.length) break;
    for (const [t, low, high, open, close] of rows) out.set(t, { time: new Date(t * 1000).toISOString(), open, high, low, close });
    end = start;
    await new Promise(r => setTimeout(r, 250));
  }
  const bars = [...out.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
  // drop the still-forming candle so every decision is on a closed bar
  if (bars.length && Date.parse(bars.at(-1).time) / 1000 + granularity > Date.now() / 1000) bars.pop();
  return bars.slice(-count);
}

export function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const head = lines[0].toLowerCase().split(",").map(s => s.trim());
  const col = n => head.findIndex(h => h === n || h.startsWith(n));
  const ix = { time: Math.max(col("time"), col("date")), open: col("open"), high: col("high"), low: col("low"), close: col("close") };
  if (Object.values(ix).some(i => i < 0)) throw new Error("CSV needs time/date, open, high, low, close columns");
  return lines.slice(1).map(l => l.split(",")).filter(r => r.length >= head.length)
    .map(r => ({ time: r[ix.time].trim(), open: +r[ix.open], high: +r[ix.high], low: +r[ix.low], close: +r[ix.close] }))
    .filter(b => b.close > 0 && b.high >= b.low);
}

const pct = x => (x == null ? "–" : `${(x * 100).toFixed(1)}%`);

async function main() {
  const { values: o } = parseArgs({
    options: {
      mode: { type: "string", default: "signal" },
      symbol: { type: "string", default: "BTC-USD" },
      granularity: { type: "string", default: "86400" },
      bars: { type: "string", default: "2000" },
      csv: { type: "string" },
      synthetic: { type: "boolean", default: false },
      threshold: { type: "string", default: "0.8" },
      equity: { type: "string", default: "10000" },
      "cost-bps": { type: "string", default: "10" },
      "max-leverage": { type: "string", default: "1" },
      "max-risk": { type: "string", default: "0.01" },
      "daily-loss": { type: "string", default: "0.03" },
      "macro-drop": { type: "string", default: "0.025" },
      "no-short": { type: "boolean", default: false },
      out: { type: "string" },
    },
  });
  const gran = +o.granularity;
  let bars, source;
  if (o.synthetic) { bars = synthetic(+o.bars).bars; source = "synthetic"; }
  else if (o.csv) { bars = parseCsv(await readFile(o.csv, "utf8")); source = o.csv; }
  else { bars = await coinbaseBars(o.symbol, gran, +o.bars); source = `Coinbase ${o.symbol} ${gran}s`; }
  if (bars.length < 450) throw new Error(`Need at least ~450 bars, got ${bars.length}`);

  const res = run(bars, {
    threshold: +o.threshold, startEquity: +o.equity, costBps: +o["cost-bps"], maxLeverage: +o["max-leverage"], allowShort: !o["no-short"],
    maxRiskPct: +o["max-risk"], dailyLossLimit: +o["daily-loss"], macroDrop: +o["macro-drop"],
  });
  const barsPerYear = o.csv || o.synthetic ? 365 : (365 * 86400) / gran;
  const summary = summarize(res, barsPerYear);
  const last = res.lastReading;

  console.log(`HMM regime bot — ${source}, ${bars.length} bars, last close ${bars.at(-1).time}`);
  console.log(`\nRegime now: ${last.regime} (${pct(last.confidence)} confidence, threshold ${pct(res.config.threshold)})`);
  for (const r of REGIMES) console.log(`  ${r.padEnd(11)} ${pct(last.probs[r]).padStart(6)} ${"█".repeat(Math.round(last.probs[r] * 30))}`);
  const pos = res.openPosition;
  if (pos) console.log(`\nOpen position: ${pos.side > 0 ? "LONG" : "SHORT"} ${pos.setup} from ${pos.entry.toFixed(2)}, stop ${pos.stop.toFixed(2)}, notional $${pos.notional.toFixed(0)}${pos.notional === 0 ? " (shadow: Half-Kelly is 0 for this setup)" : ""}`);
  const na = res.nextAction;
  if (!na) console.log(last.confidence < res.config.threshold ? "\nNext: no trade — no regime reaches the confidence threshold." : "\nNext: no trade signal.");
  else if (na.type === "exit") console.log(`\nNext: EXIT at the next open (${na.reason}).`);
  else console.log(`\nNext: ENTER ${na.side > 0 ? "LONG" : "SHORT"} (${na.setup}) at the next open; sized with Half-Kelly at the fill.`);

  if (o.mode === "backtest") {
    console.log(`\nWalk-forward backtest (refit every ${res.config.refitEvery} bars on the last ${res.config.trainBars}; fills at next open; ${res.config.costBps} bps fees + ${res.config.slippageBps} bps slippage per side, ${res.config.stopSlippageBps} bps extra on stops; ≤ ${res.config.maxRiskPct * 100}% of equity at risk per trade)`);
    console.log(`  Return ${pct(summary.totalReturn)}  (buy & hold ${pct(summary.buyAndHold)})  CAGR ${pct(summary.cagr)}  Sharpe ${summary.sharpe?.toFixed(2) ?? "–"}  Max DD ${pct(summary.maxDrawdown)}`);
    console.log(`  Trades ${summary.trades} (${summary.sizedTrades} sized, the rest shadow trades while Half-Kelly was 0), win rate ${pct(summary.winRate)}`);
    console.log(`  Signals: ${summary.signals.accepted} accepted, ${summary.signals.skipped} skipped (no edge yet), ${summary.signals.vetoed} vetoed` +
      (Object.keys(summary.signals.vetoReasons).length ? ` (${Object.entries(summary.signals.vetoReasons).map(([k, v]) => `${k} ×${v}`).join(", ")})` : ""));
    if (summary.killed) console.log(`  KILL SWITCH tripped ${summary.killed.time}: ${summary.killed.reason}`);
    console.log(`  Time in regime: ${REGIMES.map(r => `${r} ${pct(summary.timeInRegime[r])}`).join(", ")}; ≥ threshold ${pct(summary.confidentShare)} of bars`);
    for (const [k, s] of Object.entries(summary.bySetup))
      console.log(`  ${k.padEnd(22)} ${String(s.trades).padStart(3)} trades  win ${pct(s.winRate).padStart(6)}  avg ${pct(s.avgRet).padStart(6)}  P&L $${s.pnl.toFixed(0)}`);
  }

  if (o.out) {
    await writeFile(o.out, JSON.stringify({ source, generated: new Date().toISOString(), summary, lastReading: last, nextAction: na,
      openPosition: pos, trades: res.trades, fits: res.fits, equityCurve: res.equityCurve, readings: res.readings.filter(Boolean) }, null, 1));
    console.log(`\nWrote ${o.out}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
