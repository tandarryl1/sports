"""Data layer: timestamped CSVs with provenance. PAPER TRADING ONLY.

Four tables (UTC ISO timestamps):
  prices.csv    timestamp, token, price, volume_1h_usd, liquidity_usd, market_cap_usd, source
  tokens.csv    token, name, created_at, top10_holder_pct, holder_count, as_of, source
  activity.csv  timestamp, wallet_label, token, side, size_usd, evidence_url, source
  btc.csv       timestamp, price, source
Empty cells are kept as missing (NaN) and reported as UNKNOWN; nothing is filled in.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

SCHEMA = {
    "prices": ["timestamp", "token", "price", "volume_1h_usd", "liquidity_usd", "market_cap_usd", "source"],
    "tokens": ["token", "name", "created_at", "top10_holder_pct", "holder_count", "as_of", "source"],
    "activity": ["timestamp", "wallet_label", "token", "side", "size_usd", "evidence_url", "source"],
    "btc": ["timestamp", "price", "source"],
}
TIME_COLS = {"prices": ["timestamp"], "tokens": ["created_at", "as_of"], "activity": ["timestamp"], "btc": ["timestamp"]}


def _missing(v):
    return v is None or (isinstance(v, float) and np.isnan(v)) or v is pd.NaT or (isinstance(v, str) and not v.strip())


@dataclass
class Dataset:
    prices: pd.DataFrame
    tokens: pd.DataFrame
    activity: pd.DataFrame
    btc: pd.DataFrame
    label: str = "USER DATA"
    issues: list = field(default_factory=list)

    def __post_init__(self):
        for name in SCHEMA:
            df = getattr(self, name)
            missing_cols = [c for c in SCHEMA[name] if c not in df.columns]
            if missing_cols:
                raise ValueError(f"{name}: missing columns {missing_cols}")
            df = df.copy()
            for c in TIME_COLS[name]:
                df[c] = pd.to_datetime(df[c], utc=True, errors="coerce")
            if "timestamp" in df:
                bad = df["timestamp"].isna().sum()
                if bad:
                    self.issues.append(f"{name}: {bad} rows without a valid timestamp were dropped")
                df = df.dropna(subset=["timestamp"]).sort_values("timestamp").reset_index(drop=True)
            setattr(self, name, df)
        self._by_token = {t: g.reset_index(drop=True) for t, g in self.prices.groupby("token")}

    # ---- lookups (never look past `t`)
    def token_meta(self, token):
        rows = self.tokens[self.tokens["token"] == token]
        return None if rows.empty else rows.iloc[-1]

    def price_at(self, token, t):
        """Latest price row at or before t (or None)."""
        g = self._by_token.get(token)
        if g is None:
            return None
        g = g[g["timestamp"] <= t]
        return None if g.empty else g.iloc[-1]

    def first_price_after(self, token, t):
        g = self._by_token.get(token)
        if g is None:
            return None
        g = g[g["timestamp"] >= t]
        return None if g.empty else g.iloc[0]

    def path(self, token, t0, t1=None):
        g = self._by_token.get(token)
        if g is None:
            return g
        g = g[g["timestamp"] > t0]
        return g if t1 is None else g[g["timestamp"] <= t1]

    def btc_change(self, t, minutes):
        """BTC return over the `minutes` before t, from observed prices only; None if unknown."""
        b = self.btc[self.btc["timestamp"] <= t]
        if b.empty:
            return None
        now = b.iloc[-1]
        past = b[b["timestamp"] <= t - pd.Timedelta(minutes=minutes)]
        if past.empty:
            return None
        return float(now["price"]) / float(past.iloc[-1]["price"]) - 1.0

    def end_time(self):
        return self.prices["timestamp"].max()


def load_csv_dir(path, label="USER DATA"):
    frames = {}
    for name in SCHEMA:
        f = os.path.join(path, f"{name}.csv")
        if not os.path.exists(f):
            raise FileNotFoundError(f"missing {f}")
        frames[name] = pd.read_csv(f)
    return Dataset(**frames, label=label)


def load_uploads(files: dict, label="UPLOADED DATA"):
    """files: {name: file-like} for prices/tokens/activity/btc."""
    return Dataset(**{n: pd.read_csv(files[n]) for n in SCHEMA}, label=label)
