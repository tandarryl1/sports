"""The twelve research roles, grouped into the five rule families. PAPER TRADING ONLY.

Each role is a plain, deterministic function that returns a Finding. No role calls a model or
makes a judgement that isn't written down here. Statuses:
  PASS     check passed on sourced data (never means "safe")
  WARN     suspicious; a human must review before any paper trade
  FAIL     hard rule broken → candidate rejected
  UNKNOWN  required data missing or unsourced → candidate rejected
  VETO     GUARD / CHIEF blocks new positions
  SKIP     not a candidate (COPY WATCHER filter)
  INFO     informational only
Every value carries a label: SOURCE-DERIVED (read or computed from the input data) or
SIMULATED (produced by the paper model).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import pandas as pd

SRC, SIM = "SOURCE-DERIVED", "SIMULATED"

ROLES = [
    (1, "Data Ingest", "COPY WATCHER"),
    (2, "Trader-Activity Watcher", "COPY WATCHER"),
    (3, "Token-Age Checker", "HOLDER WATCH"),
    (4, "Holder Checker", "HOLDER WATCH"),
    (5, "Liquidity Checker", "HOLDER WATCH"),
    (6, "Momentum Analyst", "SIZER"),
    (7, "Slippage Estimator", "SIZER"),
    (8, "Position-Sizing Calculator", "SIZER"),
    (9, "Portfolio Risk Guard", "GUARD"),
    (10, "BTC Macro Monitor", "CHIEF"),
    (11, "Paper Order Simulator", "GUARD"),
    (12, "Audit Reviewer", "CHIEF"),
]
FAMILIES = ["COPY WATCHER", "HOLDER WATCH", "SIZER", "GUARD", "CHIEF"]
ROLE_NAME = {r: n for r, n, _ in ROLES}
ROLE_FAMILY = {r: f for r, _, f in ROLES}


@dataclass
class Finding:
    role: int
    status: str
    message: str
    values: dict = field(default_factory=dict)

    @property
    def name(self):
        return ROLE_NAME[self.role]

    @property
    def family(self):
        return ROLE_FAMILY[self.role]

    def as_dict(self):
        return {"role": self.role, "name": self.name, "family": self.family, "status": self.status, "message": self.message, "values": self.values}


def v(value, label):
    if isinstance(value, float) and not math.isnan(value):
        value = round(value, 6)
    return {"value": value, "label": label}


def missing(x):
    return x is None or (isinstance(x, float) and math.isnan(x)) or x is pd.NaT


# ---------------------------------------------------------------- COPY WATCHER
def data_ingest(ds, ev, s):
    """1. Price row available, fresh, and complete at the alert time."""
    t, token = ev["timestamp"], ev["token"]
    row = ds.price_at(token, t)
    if row is None:
        return Finding(1, "UNKNOWN", f"no price data for {token} at or before the alert")
    age_min = (t - row["timestamp"]).total_seconds() / 60
    vals = {"price": v(float(row["price"]), SRC), "price_time": v(str(row["timestamp"]), SRC), "staleness_min": v(age_min, SRC),
            "source": v(row["source"], SRC)}
    if age_min > s.max_stale_minutes:
        return Finding(1, "FAIL", f"stale price data: last price is {age_min:.0f} min old (limit {s.max_stale_minutes:.0f})", vals)
    gaps = [c for c in ("liquidity_usd", "market_cap_usd") if missing(row[c])]
    if gaps:
        return Finding(1, "UNKNOWN", f"missing fields: {', '.join(gaps)}", vals)
    return Finding(1, "PASS", f"fresh price ({age_min:.0f} min old) from {row['source']}", vals)


def activity_watcher(ev, s):
    """2. Only observed BUYS of at least min_trade_size_usd become candidate alerts. No copy trade is executed."""
    vals = {"wallet": v(ev["wallet_label"], SRC), "side": v(ev["side"], SRC), "size_usd": v(float(ev["size_usd"]), SRC),
            "evidence": v(ev["evidence_url"], SRC)}
    if str(ev["side"]).lower() != "buy":
        return Finding(2, "SKIP", f"observed {ev['side']}, not a buy", vals)
    if missing(ev["size_usd"]) or float(ev["size_usd"]) < s.min_trade_size_usd:
        return Finding(2, "SKIP", f"observed size ${float(ev['size_usd']):,.0f} below the ${s.min_trade_size_usd:,.0f} threshold", vals)
    return Finding(2, "PASS", f"candidate alert: {ev['wallet_label']} bought ${float(ev['size_usd']):,.0f} of {ev['token']} "
                              "(following a wallet does not make a trade profitable)", vals)


# ---------------------------------------------------------------- HOLDER WATCH
def token_age(meta, ev, s):
    """3."""
    if meta is None or missing(meta["created_at"]):
        return Finding(3, "UNKNOWN", "token creation time not sourced")
    hours = (ev["timestamp"] - meta["created_at"]).total_seconds() / 3600
    vals = {"age_hours": v(hours, SRC)}
    if hours < s.min_token_age_hours:
        return Finding(3, "FAIL", f"token is {hours:.1f}h old (minimum {s.min_token_age_hours:.0f}h)", vals)
    return Finding(3, "PASS", f"token age {hours / 24:.1f} days", vals)


def holder_check(meta, s):
    """4. Concentration heuristics. A flag is a review warning, never proof of fraud or safety."""
    if meta is None or missing(meta["top10_holder_pct"]) or missing(meta["holder_count"]):
        return Finding(4, "UNKNOWN", "holder concentration / holder count not sourced: UNKNOWN")
    top, n = float(meta["top10_holder_pct"]), int(meta["holder_count"])
    vals = {"top10_holder_pct": v(top, SRC), "holder_count": v(n, SRC), "as_of": v(str(meta["as_of"]), SRC)}
    if top > s.max_top10_holder_pct:
        return Finding(4, "FAIL", f"top-10 holders own {top:.0%} (limit {s.max_top10_holder_pct:.0%}): suspicious concentration", vals)
    warns = []
    if top > s.warn_top10_holder_pct:
        warns.append(f"top-10 holders own {top:.0%} (review above {s.warn_top10_holder_pct:.0%})")
    if n < s.min_holder_count:
        warns.append(f"only {n} holders (review below {s.min_holder_count})")
    if warns:
        return Finding(4, "WARN", "; ".join(warns) + " — needs human review", vals)
    return Finding(4, "PASS", f"no concentration flag (top-10 {top:.0%}, {n:,} holders); this is not a safety rating", vals)


def liquidity_check(price_row, s):
    """5."""
    if price_row is None or missing(price_row["liquidity_usd"]):
        return Finding(5, "UNKNOWN", "pool liquidity not sourced")
    liq = float(price_row["liquidity_usd"])
    vals = {"liquidity_usd": v(liq, SRC)}
    if liq < s.min_liquidity_usd:
        return Finding(5, "FAIL", f"illiquid: ${liq:,.0f} liquidity (minimum ${s.min_liquidity_usd:,.0f})", vals)
    return Finding(5, "PASS", f"${liq:,.0f} liquidity", vals)


# ---------------------------------------------------------------- SIZER
def momentum(ds, ev, s):
    """6. Price change over the lookback, from observed prices only."""
    t = ev["timestamp"]
    now = ds.price_at(ev["token"], t)
    past = ds.price_at(ev["token"], t - pd.Timedelta(minutes=s.momentum_lookback_minutes))
    if now is None or past is None:
        return Finding(6, "INFO", "not enough price history for momentum")
    chg = float(now["price"]) / float(past["price"]) - 1
    vals = {"change": v(chg, SRC), "lookback_min": v(s.momentum_lookback_minutes, SRC)}
    if chg <= -s.momentum_warn_pct:
        return Finding(6, "WARN", f"price fell {chg:.1%} in {s.momentum_lookback_minutes} min — review", vals)
    return Finding(6, "PASS", f"{chg:+.1%} over {s.momentum_lookback_minutes} min", vals)


def slippage_frac(size, liquidity, s):
    """Per-side adverse slippage estimate: base + price impact (≈ impact_coeff × size ÷ liquidity)."""
    return s.base_slippage_bps / 1e4 + s.impact_coeff * size / liquidity


def loss_per_dollar(size, liquidity, s):
    """Modelled loss per $1 of position if the stop is hit: stop + gap buffer + 2 fees + entry and exit slippage."""
    return s.stop_pct + s.gap_buffer_pct + 2 * s.fee_bps / 1e4 + 2 * slippage_frac(size, liquidity, s)


def size_position(price_row, equity, free_equity, s):
    """8. Deterministic sizing. Returns (Finding, size or None)."""
    required = {"stop_pct": s.stop_pct, "fee_bps": s.fee_bps, "max_loss_pct": s.max_loss_pct}
    bad = [k for k, x in required.items() if missing(x) or x is None or x <= 0]
    if bad:
        return Finding(8, "FAIL", f"missing risk assumptions: {', '.join(bad)}"), None
    if price_row is None or missing(price_row["liquidity_usd"]) or missing(price_row["market_cap_usd"]):
        return Finding(8, "UNKNOWN", "cannot size: liquidity or market cap not sourced"), None
    liq, mcap = float(price_row["liquidity_usd"]), float(price_row["market_cap_usd"])
    budget = equity * s.max_loss_pct
    size = budget / loss_per_dollar(0, liq, s)
    for _ in range(20):  # slippage grows with size: iterate to a fixed point
        size = budget / loss_per_dollar(size, liq, s)
    caps = {"1% max-loss rule": size, "liquidity cap": s.max_pct_of_liquidity * liq,
            "market-cap cap": s.effective_mcap_cap * mcap, "free virtual equity": free_equity}
    requested = s.post_allocation * equity if s.post_allocation else None
    final = min(caps.values()) if requested is None else min(requested, *caps.values())
    binding = min(caps, key=caps.get) if requested is None or requested > min(caps.values()) else "post allocation"
    lpd = loss_per_dollar(final, liq, s)
    vals = {"equity": v(equity, SIM), "risk_budget": v(budget, SIM), "size_usd": v(final, SIM), "binding_cap": v(binding, SIM),
            "modelled_loss_at_stop": v(final * lpd, SIM), "caps": v({k: round(x, 4) for k, x in caps.items()}, SIM)}
    if requested is not None:
        vals["post_allocation_requested"] = v(requested, SIM)
    if final < 1.0:
        return Finding(8, "FAIL", f"position would be ${final:.2f}: below the $1 simulated minimum ({binding})", vals), None
    msg = f"size ${final:,.2f} (limited by {binding}); modelled loss at stop ${final * lpd:,.2f} = {final * lpd / equity:.2%} of equity"
    if requested is not None and requested > final + 1e-9:
        msg += f"; post-style allocation ${requested:,.2f} reduced: excessive size"
    return Finding(8, "PASS", msg, vals), final


def slippage_check(size, price_row, s):
    """7. Estimated entry slippage at the chosen size."""
    if size is None or price_row is None or missing(price_row["liquidity_usd"]):
        return Finding(7, "UNKNOWN", "no size / liquidity to estimate slippage"), None
    sl = slippage_frac(size, float(price_row["liquidity_usd"]), s)
    vals = {"slippage_bps": v(sl * 1e4, SIM)}
    if sl * 1e4 > s.max_slippage_bps:
        return Finding(7, "FAIL", f"estimated slippage {sl * 1e4:.0f} bps exceeds {s.max_slippage_bps:.0f} bps (liquidity gap)", vals), sl
    return Finding(7, "PASS", f"estimated slippage {sl * 1e4:.0f} bps per side", vals), sl


# ---------------------------------------------------------------- GUARD
def risk_guard(state, s):
    """9. Kill switch, daily loss shutdown, open-position limit."""
    vals = {"open_positions": v(state["open_positions"], SIM), "day_pnl_pct": v(state["day_pnl_pct"], SIM)}
    if s.kill_switch:
        return Finding(9, "VETO", "KILL SWITCH is on: no new virtual positions", vals)
    if state["day_pnl_pct"] <= -s.daily_loss_pct:
        return Finding(9, "VETO", f"daily loss shutdown: {state['day_pnl_pct']:.2%} today (limit −{s.daily_loss_pct:.0%})", vals)
    if state["open_positions"] >= s.max_open_positions:
        return Finding(9, "VETO", f"max open positions reached ({s.max_open_positions})", vals)
    return Finding(9, "PASS", "within loss limits; position slot free", vals)


# ---------------------------------------------------------------- CHIEF
def btc_macro(ds, t, alarms, s):
    """10. BTC drop alarm. Once raised, new positions stay vetoed until an operator acknowledges it."""
    chg = ds.btc_change(t, s.btc_window_minutes)
    if chg is None:
        return Finding(10, "UNKNOWN", "BTC price history not available: macro risk UNKNOWN")
    vals = {"btc_change": v(chg, SRC), "window_min": v(s.btc_window_minutes, SRC)}
    if chg <= -s.btc_drop_pct:
        alarm_id = f"BTC-{t.strftime('%Y%m%d-%H%M')}"
        if not any(a["id"] == alarm_id for a in alarms):
            alarms.append({"id": alarm_id, "time": t, "btc_change": chg})
        return Finding(10, "VETO", f"BTC {chg:.2%} in {s.btc_window_minutes} min (alarm at −{s.btc_drop_pct:.1%}): elevated market risk, alarm {alarm_id}", vals)
    open_alarms = [a for a in alarms if a["time"] <= t and a["id"] not in s.acknowledged_alarms]
    if open_alarms:
        return Finding(10, "VETO", f"awaiting operator review of alarm {open_alarms[-1]['id']}", vals)
    return Finding(10, "PASS", f"BTC {chg:+.2%} in {s.btc_window_minutes} min", vals)


def audit(trace, decision):
    """12. Trace must hold roles 1–11, every value must be labelled, and nothing UNKNOWN may be approved."""
    roles = {f["role"] for f in trace}
    problems = []
    if not set(range(1, 12)) <= roles and decision["status"] not in ("SKIPPED",):
        problems.append(f"trace missing roles {sorted(set(range(1, 12)) - roles)}")
    for f in trace:
        for k, val in f["values"].items():
            if val.get("label") not in (SRC, SIM):
                problems.append(f"{f['name']}.{k} unlabelled")
    if decision["status"] == "APPROVED" and any(f["status"] in ("UNKNOWN", "FAIL", "VETO", "WARN") for f in trace):
        problems.append("approved despite a non-passing check")
    if problems:
        return Finding(12, "FAIL", "; ".join(problems))
    return Finding(12, "PASS", f"trace complete ({len(trace)} findings), all values labelled")
