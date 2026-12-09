#!/usr/bin/env python3
"""Command-line run of 12 Desk Lab on the labeled synthetic dataset (or --data DIR of CSVs).

    python demo.py             # decisions table, the rejected/approved walk-through, metrics
    python demo.py --data my_csvs/ --balance 64

PAPER TRADING ONLY — every P&L figure is SIMULATED.
"""
import argparse

from desklab import synthetic
from desklab.config import Settings
from desklab.data import load_csv_dir
from desklab.engine import run


def show_trace(d):
    print(f"\n--- {d['token']} @ {d['time']:%Y-%m-%d %H:%M} UTC · {d['wallet']} bought ${d['size_observed']:,.0f} · {d['status']}")
    for f in d["trace"]:
        print(f"  [{f['role']:>2}] {f['name']:<27} {f['status']:<8} {f['message']}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data")
    ap.add_argument("--balance", type=float, default=64.0)
    a = ap.parse_args()
    ds = load_csv_dir(a.data) if a.data else synthetic.build()
    res = run(ds, Settings(starting_balance=a.balance))
    print(f"PAPER TRADING — NO REAL RETURNS · data: {ds.label}")
    print(res.decisions_frame().to_string(index=False, max_colwidth=70))
    rejected = next((d for d in res.decisions if d["token"] == "RUGX"), None) or next((d for d in res.decisions if d["status"] == "REJECTED"), None)
    approved = next((d for d in res.decisions if d["status"] == "APPROVED"), None)
    print("\n=== Step 4: a rejected candidate ===")
    if rejected:
        show_trace(rejected)
    print("\n=== Step 4: an approved PAPER candidate ===")
    if approved:
        show_trace(approved)
    print("\n=== Metrics (SIMULATED) ===")
    for k, val in res.metrics.items():
        print(f"  {k:<24} {val:.4f}" if isinstance(val, float) else f"  {k:<24} {val}")
    if res.alarms:
        ids = tuple(a["id"] for a in res.alarms)
        print(f"\n=== After an operator reviews and acknowledges BTC alarm(s) {', '.join(ids)} ===")
        res2 = run(ds, Settings(starting_balance=a.balance, acknowledged_alarms=ids))
        print(res2.decisions_frame()[["time", "token", "status", "reason", "paper_size", "pnl"]].to_string(index=False, max_colwidth=80))
        for d in res2.decisions:
            if d["status"] == "APPROVED" and "gapped" in (d["trade"] or {}).get("exit_reason", ""):
                show_trace(d)
        print(f"\n  net P&L {res2.metrics['net_pnl']:+.2f} (SIMULATED) vs copy-every-alert baseline {res2.metrics['baseline_net_pnl']:+.2f}; "
              f"max drawdown {res2.metrics['max_drawdown']:.2%} vs {res2.metrics['baseline_max_drawdown']:.2%}")


if __name__ == "__main__":
    main()
