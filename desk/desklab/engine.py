"""Virtual broker and decision pipeline. PAPER TRADING ONLY.

There is no exchange connection, wallet, private key or order endpoint anywhere in this package.
"Fills" are computed from observed prices in the input data, with fees, adverse slippage and
real gaps (a stop is filled at the first observed price at or below it, however far below).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import pandas as pd

from . import agents as A
from .agents import SIM, SRC, v

STATUS_ORDER = ["APPROVED", "REVIEW", "VETOED", "REJECTED", "SKIPPED"]


def simulate_trade(ds, token, alert_time, size, s):
    """Paper entry after the latency, then exits on the observed path. Returns dict or (None, reason)."""
    want = alert_time + pd.Timedelta(minutes=s.entry_latency_minutes)
    row = ds.first_price_after(token, want)
    if row is None:
        return None, "no observed price to fill at"
    lag = (row["timestamp"] - want).total_seconds() / 60
    if lag > s.max_stale_minutes:
        return None, f"next observed price is {lag:.0f} min after the intended fill (stale)"
    liq = float(row["liquidity_usd"]) if not A.missing(row["liquidity_usd"]) else None
    if not liq:
        return None, "no liquidity at fill time"
    slip = A.slippage_frac(size, liq, s)
    entry_obs = float(row["price"])
    entry = entry_obs * (1 + slip)
    qty = size / entry
    stop, tp = entry * (1 - s.stop_pct), entry * (1 + s.take_profit_pct)
    deadline = row["timestamp"] + pd.Timedelta(minutes=s.max_hold_minutes)
    exit_row, reason = None, None
    for _, r in ds.path(token, row["timestamp"]).iterrows():
        p = float(r["price"])
        if p <= stop:
            exit_row, reason = r, "stop" if p >= stop * 0.999 else "stop (gapped through: filled below the stop)"
            break
        if p >= tp:
            exit_row, reason = r, "take profit"
            break
        if r["timestamp"] >= deadline:
            exit_row, reason = r, "time exit"
            break
    if exit_row is None:
        last = ds.path(token, row["timestamp"])
        if last is None or last.empty:
            exit_row, reason = row, "end of data"
        else:
            exit_row, reason = last.iloc[-1], "end of data"
    exit_obs = float(exit_row["price"])
    exit_liq = float(exit_row["liquidity_usd"]) if not A.missing(exit_row["liquidity_usd"]) else liq
    exit_slip = A.slippage_frac(qty * exit_obs, max(exit_liq, 1.0), s)
    exit_fill = exit_obs * (1 - exit_slip)
    proceeds = qty * exit_fill
    fees = (size + proceeds) * s.fee_bps / 1e4
    pnl = proceeds - size - fees
    return {
        "token": token, "entry_time": row["timestamp"], "entry_observed": entry_obs, "entry_fill": entry, "qty": qty, "size_usd": size,
        "stop": stop, "take_profit": tp, "exit_time": exit_row["timestamp"], "exit_observed": exit_obs, "exit_fill": exit_fill,
        "exit_reason": reason, "fees": fees, "slippage_cost": size * slip / (1 + slip) + qty * exit_obs * exit_slip, "pnl": pnl,
        "return_pct": pnl / size, "label": SIM,
    }, None


@dataclass
class Result:
    settings: object
    dataset_label: str
    decisions: list = field(default_factory=list)
    trades: list = field(default_factory=list)
    baseline_trades: list = field(default_factory=list)
    alarms: list = field(default_factory=list)
    equity_curve: pd.DataFrame = None
    baseline_curve: pd.DataFrame = None
    metrics: dict = field(default_factory=dict)

    def decisions_frame(self):
        rows = []
        for d in self.decisions:
            rows.append({k: d[k] for k in ("time", "token", "wallet", "size_observed", "status", "reason")} |
                        {"paper_size": d.get("size"), "pnl": d.get("trade", {}).get("pnl") if d.get("trade") else None,
                         "counterfactual_pnl": d.get("counterfactual", {}).get("pnl") if d.get("counterfactual") else None})
        return pd.DataFrame(rows)

    def trades_frame(self):
        return pd.DataFrame(self.trades)


def _equity_at(t, start, trades, ds):
    eq = start + sum(tr["pnl"] for tr in trades if tr["exit_time"] <= t)
    for tr in trades:
        if tr["entry_time"] <= t < tr["exit_time"]:
            row = ds.price_at(tr["token"], t)
            if row is not None:
                eq += tr["qty"] * float(row["price"]) - tr["size_usd"]
    return eq


def run(ds, s) -> Result:
    res = Result(settings=s, dataset_label=ds.label)
    trades, base_trades, alarms = [], [], res.alarms
    for _, ev in ds.activity.iterrows():
        t, token = ev["timestamp"], ev["token"]
        trace = []
        decision = {"time": t, "token": token, "wallet": ev["wallet_label"], "size_observed": float(ev["size_usd"]),
                    "evidence": ev["evidence_url"], "source": ev["source"]}
        f2 = A.activity_watcher(ev, s)
        if f2.status == "SKIP":
            trace.append(f2.as_dict())
            decision.update(status="SKIPPED", reason=f2.message, trace=trace)
            trace.append(A.audit(trace, decision).as_dict())
            res.decisions.append(decision)
            continue
        price_row = ds.price_at(token, t)
        meta = ds.token_meta(token)
        equity = _equity_at(t, s.starting_balance, trades, ds)
        open_pos = [tr for tr in trades if tr["entry_time"] <= t < tr["exit_time"]]
        free = equity - sum(tr["size_usd"] for tr in open_pos)
        day0 = t.normalize()
        day_start = _equity_at(day0, s.starting_balance, trades, ds)
        state = {"open_positions": len(open_pos), "day_pnl_pct": equity / day_start - 1}

        f1 = A.data_ingest(ds, ev, s)
        f3 = A.token_age(meta, ev, s)
        f4 = A.holder_check(meta, s)
        f5 = A.liquidity_check(price_row, s)
        f6 = A.momentum(ds, ev, s)
        f8, size = A.size_position(price_row, equity, free, s)
        f7, _slip = A.slippage_check(size, price_row, s)
        f9 = A.risk_guard(state, s)
        f10 = A.btc_macro(ds, t, alarms, s)
        checks = [f1, f2, f3, f4, f5, f6, f7, f8, f9, f10]
        fails = [f for f in checks if f.status in ("FAIL", "UNKNOWN")]
        vetoes = [f for f in checks if f.status == "VETO"]
        warns = [f for f in checks if f.status == "WARN"]
        if fails:
            status, reason = "REJECTED", "; ".join(f"{f.name}: {f.message}" for f in fails)
        elif vetoes:
            status, reason = "VETOED", "; ".join(f"{f.name}: {f.message}" for f in vetoes)
        elif warns:
            status, reason = "REVIEW", "; ".join(f"{f.name}: {f.message}" for f in warns)
        else:
            status, reason = "APPROVED", "all checks passed"
        trade = None
        if status == "APPROVED":
            trade, why = simulate_trade(ds, token, t, size, s)
            if trade is None:
                status, reason = "REJECTED", f"Paper Order Simulator: {why}"
                f11 = A.Finding(11, "FAIL", why)
            else:
                trades.append(trade)
                f11 = A.Finding(11, "PASS", f"paper fill {trade['entry_fill']:.6g} (observed {trade['entry_observed']:.6g} + slippage), "
                                            f"exit {trade['exit_reason']} at {trade['exit_fill']:.6g}, P&L ${trade['pnl']:+.2f} after fees",
                                {"entry_fill": v(trade["entry_fill"], SIM), "exit_fill": v(trade["exit_fill"], SIM),
                                 "stop": v(trade["stop"], SIM), "fees": v(trade["fees"], SIM), "pnl": v(trade["pnl"], SIM),
                                 "next_observed_price": v(trade["entry_observed"], SRC)})
        else:
            # counterfactual: what the same paper rules would have done (for false-positive tracking)
            cf_size = size or max(1.0, s.baseline_allocation * equity)
            cf, why = simulate_trade(ds, token, t, cf_size, s) if ds.price_at(token, t) is not None else (None, "no data")
            decision["counterfactual"] = cf
            f11 = A.Finding(11, "INFO", "not filled" + (f"; counterfactual P&L ${cf['pnl']:+.2f} (SIMULATED)" if cf else f"; no counterfactual ({why})"),
                            {"counterfactual_pnl": v(cf["pnl"], SIM)} if cf else {})
        trace = [f.as_dict() for f in sorted(checks + [f11], key=lambda f: f.role)]
        decision.update(status=status, reason=reason, size=size if status == "APPROVED" else None, trade=trade, trace=trace,
                        equity_before=equity)
        trace.append(A.audit(trace, decision).as_dict())
        res.decisions.append(decision)

        # baseline: copy every alert at a fixed 5% of its equity, no checks, one position at a time
        b_eq = s.starting_balance + sum(tr["pnl"] for tr in base_trades if tr["exit_time"] <= t)
        if not any(tr["entry_time"] <= t < tr["exit_time"] for tr in base_trades):
            bt, _ = simulate_trade(ds, token, t, max(1.0, s.baseline_allocation * b_eq), s)
            if bt:
                base_trades.append(bt)

    res.trades, res.baseline_trades = trades, base_trades
    res.equity_curve = _curve(s.starting_balance, trades, ds)
    res.baseline_curve = _curve(s.starting_balance, base_trades, ds)
    res.metrics = metrics(res)
    return res


def _curve(start, trades, ds):
    pts = [(ds.activity["timestamp"].min() if len(ds.activity) else ds.end_time(), start)]
    eq = start
    for tr in sorted(trades, key=lambda x: x["exit_time"]):
        eq += tr["pnl"]
        pts.append((tr["exit_time"], eq))
    return pd.DataFrame(pts, columns=["time", "equity"])


def max_drawdown(curve):
    peak, dd = -1e18, 0.0
    for e in curve["equity"]:
        peak = max(peak, e)
        dd = max(dd, 1 - e / peak)
    return dd


def metrics(res):
    ds = res.decisions
    count = lambda st: sum(1 for d in ds if d["status"] == st)
    pnls = [t["pnl"] for t in res.trades]
    wins, losses = [p for p in pnls if p > 0], [p for p in pnls if p <= 0]
    blocked = [d for d in ds if d["status"] in ("REJECTED", "VETOED", "REVIEW") and d.get("counterfactual")]
    return {
        "label": SIM,
        "candidates": sum(1 for d in ds if d["status"] != "SKIPPED"),
        "skipped_alerts": count("SKIPPED"), "approved": count("APPROVED"), "rejected": count("REJECTED"),
        "vetoed": count("VETOED"), "review": count("REVIEW"),
        "simulated_fills": len(res.trades),
        "avg_win": sum(wins) / len(wins) if wins else None, "avg_loss": sum(losses) / len(losses) if losses else None,
        "net_pnl": sum(pnls), "fees": sum(t["fees"] for t in res.trades), "slippage_cost": sum(t["slippage_cost"] for t in res.trades),
        "ending_equity": res.settings.starting_balance + sum(pnls),
        "max_drawdown": max_drawdown(res.equity_curve),
        "false_positive_warnings": sum(1 for d in blocked if d["counterfactual"]["pnl"] > 0),
        "losses_avoided": sum(1 for d in blocked if d["counterfactual"]["pnl"] <= 0),
        "baseline_net_pnl": sum(t["pnl"] for t in res.baseline_trades), "baseline_trades": len(res.baseline_trades),
        "baseline_max_drawdown": max_drawdown(res.baseline_curve),
        "audit_failures": sum(1 for d in ds if d["trace"][-1]["status"] != "PASS"),
    }


def agent_summary(res):
    """Status per role across all decisions, for the 12 agent panels."""
    out = {}
    for r, name, fam in A.ROLES:
        counts, last = {}, None
        for d in res.decisions:
            for f in d["trace"]:
                if f["role"] == r:
                    counts[f["status"]] = counts.get(f["status"], 0) + 1
                    last = f"{d['token']}: {f['message']}"
        worst = next((st for st in ("VETO", "FAIL", "UNKNOWN", "WARN") if counts.get(st)), "PASS" if counts else "IDLE")
        out[r] = {"name": name, "family": fam, "counts": counts, "headline": worst, "last": last}
    return out
