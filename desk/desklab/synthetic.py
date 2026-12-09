"""Labeled SYNTHETIC demonstration dataset. Every row has source = "SYNTHETIC-DEMO".

Nothing here is real blockchain activity, a real wallet, a real token or a real trade. Each
scenario exists to exercise one rule of the desk:

  ALPHA    healthy token, large wallet buy, price rises        → APPROVED (take-profit)
  RUGX     8 hours old, 81% held by top 10, $9k liquidity      → REJECTED by HOLDER WATCH (price later collapses)
  NOHOLD   holder metrics missing                              → REJECTED: UNKNOWN data
  STALE    price feed stopped 4 hours before the alert         → REJECTED: stale price
  BETA     healthy, but BTC fell 3% in the last hour           → VETOED by CHIEF until an operator reviews
  GAMMA    healthy, then gaps straight through the stop        → APPROVED, adverse stop fill (loss > stop distance)
  DELTA    top-10 holders 42%: suspicious, not conclusive      → REVIEW (a human must look)
  EPSILON  healthy, drifts sideways                            → APPROVED, time exit
  ZETA     healthy, but EPSILON is still open                  → VETOED: max 1 open position
  small buys (< $100) and sells                                → SKIPPED by COPY WATCHER
"""
from __future__ import annotations

import os

import numpy as np
import pandas as pd

from .data import Dataset

SRC = "SYNTHETIC-DEMO"
T0 = pd.Timestamp("2026-01-05 00:00", tz="UTC")
T1 = pd.Timestamp("2026-01-07 00:00", tz="UTC")
STEP = pd.Timedelta(minutes=5)


def _t(s):
    return pd.Timestamp(s, tz="UTC")


def _path(anchors, rng, noise=0.002, start=T0, end=T1):
    """Log-linear interpolation between (time, price) anchors plus small noise. Anchors given as
    (timestamp, price, gap) where gap=True means jump straight to the price at that bar."""
    times = pd.date_range(start, end, freq=STEP)
    at = np.array([(a[0] - start).total_seconds() for a in anchors])
    lp = np.log([a[1] for a in anchors])
    x = np.array([(t - start).total_seconds() for t in times])
    y = np.interp(x, at, lp)
    for i, a in enumerate(anchors):
        if len(a) > 2 and a[2] and i > 0:  # gap: hold the previous level until the gap bar
            mask = (x > at[i - 1]) & (x < at[i])
            y[mask] = lp[i - 1]
    y = y + rng.normal(0, noise, len(y))
    return times, np.exp(y)


TOKENS = [
    # token, name, age (hours before T0), top10 %, holders, liquidity, mcap at price 1.0
    ("ALPHA", "Demo Alpha", 24 * 40, 0.22, 4200, 900_000, 12_000_000),
    ("RUGX", "Demo Rug", -2, 0.81, 60, 9_000, 150_000),            # created 2h after T0 → ~3h old at its alert
    ("NOHOLD", "Demo No-Holder-Data", 24 * 20, None, None, 400_000, 5_000_000),
    ("STALE", "Demo Stale Feed", 24 * 60, 0.18, 9000, 2_000_000, 30_000_000),
    ("BETA", "Demo Beta", 24 * 30, 0.25, 3100, 700_000, 9_000_000),
    ("GAMMA", "Demo Gamma", 24 * 25, 0.27, 2800, 650_000, 8_000_000),
    ("DELTA", "Demo Delta", 24 * 15, 0.42, 900, 300_000, 4_000_000),
    ("EPSILON", "Demo Epsilon", 24 * 50, 0.20, 5100, 1_100_000, 15_000_000),
    ("ZETA", "Demo Zeta", 24 * 45, 0.24, 3900, 800_000, 10_000_000),
]

ANCHORS = {
    "ALPHA": [(T0, 1.0), (_t("2026-01-05 01:00"), 1.0), (_t("2026-01-05 04:00"), 1.27), (T1, 1.15)],
    "RUGX": [(T0, 1.0), (_t("2026-01-05 05:00"), 1.4), (_t("2026-01-05 05:40"), 1.6), (_t("2026-01-05 07:00"), 0.15), (T1, 0.05)],
    "NOHOLD": [(T0, 1.0), (_t("2026-01-05 07:30"), 1.05), (T1, 1.10)],
    "STALE": [(T0, 1.0), (T1, 1.02)],
    "BETA": [(T0, 1.0), (_t("2026-01-05 14:05"), 1.03), (_t("2026-01-05 16:00"), 0.95), (T1, 0.98)],
    "GAMMA": [(T0, 1.0), (_t("2026-01-06 02:00"), 1.0), (_t("2026-01-06 03:55"), 1.02), (_t("2026-01-06 04:00"), 0.82, True), (T1, 0.80)],
    "DELTA": [(T0, 1.0), (_t("2026-01-06 06:00"), 1.05), (T1, 1.12)],
    "EPSILON": [(T0, 1.0), (_t("2026-01-06 10:00"), 1.0), (_t("2026-01-06 16:00"), 1.03), (T1, 1.01)],
    "ZETA": [(T0, 1.0), (_t("2026-01-06 10:30"), 1.0), (T1, 1.08)],
}

ACTIVITY = [
    ("2026-01-05 01:00", "Demo wallet A", "ALPHA", "buy", 2500),
    ("2026-01-05 05:00", "Demo wallet B", "RUGX", "buy", 3000),
    ("2026-01-05 07:30", "Demo wallet C", "NOHOLD", "buy", 1200),
    ("2026-01-05 10:00", "Demo wallet A", "STALE", "buy", 1800),
    ("2026-01-05 12:00", "Demo wallet D", "ALPHA", "sell", 4000),
    ("2026-01-05 14:05", "Demo wallet A", "BETA", "buy", 2200),
    ("2026-01-06 02:00", "Demo wallet B", "GAMMA", "buy", 1500),
    ("2026-01-06 06:00", "Demo wallet C", "DELTA", "buy", 900),
    ("2026-01-06 08:00", "Demo wallet E", "ALPHA", "buy", 40),
    ("2026-01-06 10:00", "Demo wallet A", "EPSILON", "buy", 2000),
    ("2026-01-06 10:30", "Demo wallet D", "ZETA", "buy", 1700),
    ("2026-01-06 18:00", "Demo wallet E", "BETA", "buy", 75),
]


def build(seed=7) -> Dataset:
    rng = np.random.default_rng(seed)
    prices = []
    for token, _name, _age, _top, _hold, liq, mcap in TOKENS:
        times, px = _path(ANCHORS[token], rng, noise=0.003 if token != "RUGX" else 0.01)
        for t, p in zip(times, px):
            if token == "STALE" and t > _t("2026-01-05 06:00"):
                break  # feed stops
            if token == "RUGX" and t < _t("2026-01-05 02:00"):
                continue  # did not exist yet
            liquidity = liq * (p if token == "RUGX" else 1.0)
            prices.append((t, token, round(float(p), 6), round(float(liq * 0.08 * (1 + rng.random())), 2), round(float(liquidity), 2),
                           round(float(mcap * p), 2), SRC))
    tokens = []
    for token, name, age, top, hold, _liq, _mcap in TOKENS:
        tokens.append((token, name, T0 - pd.Timedelta(hours=age), top, hold, T0, SRC))
    activity = [(_t(ts), w, tok, side, size, f"synthetic://demo/{tok.lower()}/{i}", SRC) for i, (ts, w, tok, side, size) in enumerate(ACTIVITY)]
    btc_times = pd.date_range(T0, T1, freq=STEP)
    btc_anchor = [(T0, 95_000), (_t("2026-01-05 13:20"), 95_400), (_t("2026-01-05 14:00"), 92_300), (_t("2026-01-05 18:00"), 93_800), (T1, 94_600)]
    _, btc_px = _path(btc_anchor, rng, noise=0.0008)
    btc = [(t, round(float(p), 2), SRC) for t, p in zip(btc_times, btc_px)]
    return Dataset(
        prices=pd.DataFrame(prices, columns=["timestamp", "token", "price", "volume_1h_usd", "liquidity_usd", "market_cap_usd", "source"]),
        tokens=pd.DataFrame(tokens, columns=["token", "name", "created_at", "top10_holder_pct", "holder_count", "as_of", "source"]),
        activity=pd.DataFrame(activity, columns=["timestamp", "wallet_label", "token", "side", "size_usd", "evidence_url", "source"]),
        btc=pd.DataFrame(btc, columns=["timestamp", "price", "source"]),
        label="SYNTHETIC DEMO DATA",
    )


def write_csvs(path, seed=7):
    ds = build(seed)
    os.makedirs(path, exist_ok=True)
    for name in ("prices", "tokens", "activity", "btc"):
        getattr(ds, name).to_csv(os.path.join(path, f"{name}.csv"), index=False)
    return path


if __name__ == "__main__":
    print(write_csvs(os.path.join(os.path.dirname(__file__), "..", "data", "synthetic")))
