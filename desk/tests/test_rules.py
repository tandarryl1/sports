"""Rule tests for 12 Desk Lab (offline; synthetic data only). Run: python -m pytest -q"""
import os
import re
import sys

import pandas as pd
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from desklab import agents as A  # noqa: E402
from desklab import synthetic  # noqa: E402
from desklab.config import POST_MCAP_CAP, Settings  # noqa: E402
from desklab.data import Dataset  # noqa: E402
from desklab.engine import run, simulate_trade  # noqa: E402

T = pd.Timestamp("2026-02-01 12:00", tz="UTC")
S = Settings()


def mini(prices=None, tokens=None, activity=None, btc=None):
    """Small hand-built dataset: one healthy token 'OK' with a flat price, BTC flat."""
    times = pd.date_range(T - pd.Timedelta(hours=3), T + pd.Timedelta(hours=8), freq="5min")
    if prices is None:
        prices = [(t, "OK", 1.0, 50_000, 1_000_000, 20_000_000, "TEST") for t in times]
    if tokens is None:
        tokens = [("OK", "Ok", T - pd.Timedelta(days=30), 0.2, 5000, T, "TEST")]
    if activity is None:
        activity = [(T, "w", "OK", "buy", 1000, "test://1", "TEST")]
    if btc is None:
        btc = [(t, 90_000.0, "TEST") for t in times]
    return Dataset(
        prices=pd.DataFrame(prices, columns=["timestamp", "token", "price", "volume_1h_usd", "liquidity_usd", "market_cap_usd", "source"]),
        tokens=pd.DataFrame(tokens, columns=["token", "name", "created_at", "top10_holder_pct", "holder_count", "as_of", "source"]),
        activity=pd.DataFrame(activity, columns=["timestamp", "wallet_label", "token", "side", "size_usd", "evidence_url", "source"]),
        btc=pd.DataFrame(btc, columns=["timestamp", "price", "source"]),
        label="TEST",
    )


def only(res):
    assert len(res.decisions) == 1
    return res.decisions[0]


def role(d, r):
    return next(f for f in d["trace"] if f["role"] == r)


def test_healthy_candidate_is_approved_and_fully_traced():
    d = only(run(mini(), S))
    assert d["status"] == "APPROVED"
    assert {f["role"] for f in d["trace"]} == set(range(1, 13))
    assert role(d, 12)["status"] == "PASS"


def test_stale_price_data_is_rejected():
    times = pd.date_range(T - pd.Timedelta(hours=3), T - pd.Timedelta(hours=1), freq="5min")  # feed stops 1h before the alert
    ds = mini(prices=[(t, "OK", 1.0, 1, 1_000_000, 20_000_000, "TEST") for t in times])
    d = only(run(ds, S))
    assert d["status"] == "REJECTED"
    assert role(d, 1)["status"] == "FAIL" and "stale" in role(d, 1)["message"]


def test_missing_holder_metrics_are_unknown_and_rejected():
    ds = mini(tokens=[("OK", "Ok", T - pd.Timedelta(days=30), None, None, T, "TEST")])
    d = only(run(ds, S))
    assert role(d, 4)["status"] == "UNKNOWN"
    assert d["status"] == "REJECTED"
    # and a holder warning is never called "safe"
    assert "safe" not in role(only(run(mini(), S)), 4)["message"].replace("not a safety rating", "")


def test_concentration_warning_goes_to_human_review():
    ds = mini(tokens=[("OK", "Ok", T - pd.Timedelta(days=30), 0.42, 5000, T, "TEST")])
    d = only(run(ds, S))
    assert d["status"] == "REVIEW" and role(d, 4)["status"] == "WARN"
    assert d["trade"] is None


def test_excessive_size_is_capped_by_the_one_percent_rule():
    s = S.with_(post_allocation=0.40)  # the post's 40% allocation
    d = only(run(mini(), s))
    f8 = role(d, 8)
    assert f8["values"]["post_allocation_requested"]["value"] == pytest.approx(0.40 * 64)
    assert d["size"] < 0.40 * 64
    assert f8["values"]["modelled_loss_at_stop"]["value"] <= 0.01 * 64 + 1e-9
    assert "excessive size" in f8["message"]


def test_market_cap_limit():
    tiny_mcap = [(t, "OK", 1.0, 1, 1_000_000, 2_000, "TEST") for t in pd.date_range(T - pd.Timedelta(hours=3), T + pd.Timedelta(hours=8), freq="5min")]
    d = only(run(mini(prices=tiny_mcap), S.with_(starting_balance=10_000)))
    f8 = role(d, 8)
    assert f8["values"]["binding_cap"]["value"] == "market-cap cap"
    assert f8["values"]["size_usd"]["value"] == pytest.approx(2_000 * 0.001) or d["status"] == "REJECTED"
    # the post's 3% figure is only an illustrative toggle
    assert S.effective_mcap_cap == 0.001 and S.with_(use_post_mcap_cap=True).effective_mcap_cap == POST_MCAP_CAP


def test_liquidity_gap_rejects():
    thin = [(t, "OK", 1.0, 1, 20_000, 20_000_000, "TEST") for t in pd.date_range(T - pd.Timedelta(hours=3), T + pd.Timedelta(hours=8), freq="5min")]
    d = only(run(mini(prices=thin), S))
    assert role(d, 5)["status"] == "FAIL" and d["status"] == "REJECTED"
    # slippage estimate above the limit is also a liquidity gap
    big = S.with_(starting_balance=1_000_000, min_liquidity_usd=1, max_pct_of_liquidity=1.0, mcap_cap_pct=1.0)
    d2 = only(run(mini(prices=thin), big))
    assert role(d2, 7)["status"] == "FAIL" and "liquidity gap" in role(d2, 7)["message"]


def test_adverse_stop_fill_is_worse_than_the_stop():
    times = pd.date_range(T - pd.Timedelta(hours=3), T + pd.Timedelta(hours=8), freq="5min")
    px = [1.0 if t < T + pd.Timedelta(hours=1) else 0.70 for t in times]  # gap from 1.00 straight to 0.70
    ds = mini(prices=[(t, "OK", p, 1, 1_000_000, 20_000_000, "TEST") for t, p in zip(times, px)])
    tr, _ = simulate_trade(ds, "OK", T, 10.0, S)
    assert tr["exit_reason"].startswith("stop (gapped")
    assert tr["exit_fill"] < tr["stop"] * 0.8  # filled ~22% below the stop, at the gapped price
    assert tr["pnl"] < -10.0 * S.stop_pct  # lost more than the stop distance: a stop is not a guarantee


def test_btc_macro_alert_vetoes_until_acknowledged():
    times = pd.date_range(T - pd.Timedelta(hours=3), T + pd.Timedelta(hours=8), freq="5min")
    btc = [(t, 90_000.0 if t < T - pd.Timedelta(minutes=30) else 87_000.0, "TEST") for t in times]  # −3.3% within the hour
    later = T + pd.Timedelta(hours=4)
    acts = [(T, "w", "OK", "buy", 1000, "x", "TEST"), (later, "w", "OK", "buy", 1000, "y", "TEST")]
    res = run(mini(btc=btc, activity=acts), S)
    assert [d["status"] for d in res.decisions] == ["VETOED", "VETOED"]
    assert "awaiting operator review" in role(res.decisions[1], 10)["message"]
    alarm = res.alarms[0]["id"]
    res2 = run(mini(btc=btc, activity=acts), S.with_(acknowledged_alarms=(alarm,)))
    assert [d["status"] for d in res2.decisions] == ["VETOED", "APPROVED"]


def test_kill_switch_vetoes_everything():
    d = only(run(mini(), S.with_(kill_switch=True)))
    assert d["status"] == "VETOED" and "KILL SWITCH" in role(d, 9)["message"]


def test_daily_loss_shutdown():
    st = {"open_positions": 0, "day_pnl_pct": -0.031}
    assert A.risk_guard(st, S).status == "VETO"
    assert A.risk_guard({**st, "day_pnl_pct": -0.029}, S).status == "PASS"


def test_one_open_position_at_a_time():
    acts = [(T, "w", "OK", "buy", 1000, "x", "TEST"), (T + pd.Timedelta(minutes=30), "w2", "OK", "buy", 1000, "y", "TEST")]
    res = run(mini(activity=acts), S)  # flat price: first trade is held until the time exit
    assert [d["status"] for d in res.decisions] == ["APPROVED", "VETOED"]
    assert "max open positions" in res.decisions[1]["reason"]


def test_missing_risk_assumptions_reject():
    d = only(run(mini(), S.with_(stop_pct=0)))
    assert role(d, 8)["status"] == "FAIL" and "missing risk assumptions" in role(d, 8)["message"]
    assert d["status"] == "REJECTED"


def test_copy_watcher_threshold_and_sells():
    acts = [(T, "w", "OK", "buy", 99, "x", "TEST"), (T, "w", "OK", "sell", 5000, "y", "TEST")]
    res = run(mini(activity=acts), S)
    assert [d["status"] for d in res.decisions] == ["SKIPPED", "SKIPPED"]


def test_every_number_is_labelled_and_synthetic_scenarios_hold():
    res = run(synthetic.build(), S)
    for d in res.decisions:
        for f in d["trace"]:
            for val in f["values"].values():
                assert val["label"] in (A.SRC, A.SIM)
    by = {d["token"]: d["status"] for d in res.decisions if d["status"] != "SKIPPED"}
    assert by["RUGX"] == "REJECTED" and by["NOHOLD"] == "REJECTED" and by["STALE"] == "REJECTED"
    assert by["ALPHA"] == "APPROVED" and by["BETA"] == "VETOED"
    assert res.metrics["audit_failures"] == 0
    assert all(t["label"] == "SIMULATED" for t in res.trades)


def test_no_live_trading_code_in_the_package():
    root = os.path.join(os.path.dirname(__file__), "..")
    banned = re.compile(r"\b(ccxt|web3|eth_account|solana|private_key|sign_transaction|withdraw|requests\.post|place_order|create_order)\b", re.I)
    for folder, _, files in os.walk(root):
        if "tests" in folder:
            continue
        for f in files:
            if f.endswith(".py"):
                text = open(os.path.join(folder, f)).read()
                assert not banned.search(text), f"{f} contains live-trading code"
