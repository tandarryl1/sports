"""12 Desk Lab — Streamlit dashboard. PAPER TRADING ONLY. NO REAL RETURNS.

    streamlit run app.py
"""
import json
import os

import pandas as pd
import streamlit as st

from desklab import agents as A
from desklab import synthetic
from desklab.config import POST_ALLOCATIONS, POST_MCAP_CAP, Settings
from desklab.data import load_csv_dir, load_uploads
from desklab.engine import agent_summary, run

st.set_page_config(page_title="12 Desk Lab", page_icon="🧪", layout="wide")

COLORS = {"PASS": "#2e9d5b", "WARN": "#d08a00", "FAIL": "#d64545", "UNKNOWN": "#d64545", "VETO": "#8a4fd6",
          "SKIP": "#7a7a7a", "INFO": "#3a7bd5", "IDLE": "#7a7a7a",
          "APPROVED": "#2e9d5b", "REVIEW": "#d08a00", "REJECTED": "#d64545", "VETOED": "#8a4fd6", "SKIPPED": "#7a7a7a"}
RULES = {
    "COPY WATCHER": "Alerts on observed wallet buys ≥ the size threshold. Never copies a trade; a big wallet is not an edge.",
    "HOLDER WATCH": "Token age, holder concentration, liquidity. Missing data is UNKNOWN; warnings go to a human.",
    "SIZER": "Deterministic size: a stop-out (with fees, slippage, gap buffer) loses ≤ 1% of virtual equity.",
    "GUARD": "Stop + simulated gaps, 3% daily loss shutdown, one open position, kill switch.",
    "CHIEF": "BTC −2.5% in an hour vetoes new positions until an operator reviews. Audits every trace.",
}

st.markdown("""
<style>
.banner {background:#c62828;color:#fff;padding:14px 18px;border-radius:10px;font-size:1.5rem;font-weight:800;
  text-align:center;letter-spacing:.04em;margin-bottom:.6rem}
.card {border:1px solid rgba(128,128,128,.35);border-radius:12px;padding:14px 16px;height:100%}
.card h4 {margin:0 0 .3rem 0;font-size:1.05rem}
.card p {margin:.25rem 0;font-size:.85rem;opacity:.85}
.badge {display:inline-block;padding:2px 9px;border-radius:999px;color:#fff;font-size:.75rem;font-weight:700}
.agent {border:1px solid rgba(128,128,128,.3);border-radius:10px;padding:10px 12px;margin-bottom:.6rem;min-height:128px}
.agent .t {font-weight:700;font-size:.92rem}
.agent .f {font-size:.72rem;opacity:.7;text-transform:uppercase;letter-spacing:.05em}
.agent .m {font-size:.78rem;opacity:.85;margin-top:.3rem}
</style>
""", unsafe_allow_html=True)


def badge(status):
    return f"<span class='badge' style='background:{COLORS.get(status, '#555')}'>{status}</span>"


st.markdown("<div class='banner'>PAPER TRADING — NO REAL RETURNS</div>", unsafe_allow_html=True)
st.title("12 Desk Lab")
st.caption("A local paper-trading research desk: twelve deterministic research roles grouped into five oversight rules. "
           "No exchange connection, wallet, keys or real orders exist in this app. Educational only — not investment advice.")

if "acked" not in st.session_state:
    st.session_state.acked = []

# ---------------------------------------------------------------- sidebar: data + settings
with st.sidebar:
    st.header("Data")
    src = st.radio("Source", ["Synthetic demo (labeled)", "Upload CSVs", "CSV folder"], index=0)
    ds, err = None, None
    try:
        if src.startswith("Synthetic"):
            ds = synthetic.build()
        elif src == "Upload CSVs":
            ups = {n: st.file_uploader(f"{n}.csv", type="csv", key=n) for n in ("prices", "tokens", "activity", "btc")}
            if all(ups.values()):
                ds = load_uploads(ups)
        else:
            folder = st.text_input("Folder with prices/tokens/activity/btc.csv", "data/synthetic")
            if folder and os.path.isdir(folder):
                ds = load_csv_dir(folder, label=f"CSV: {folder}")
    except Exception as e:  # show the problem, never guess data
        err = str(e)

    st.header("Risk settings")
    d = Settings()
    bal = st.number_input("Virtual starting balance ($)", 1.0, 1e9, d.starting_balance, step=1.0)
    max_loss = st.slider("Max loss per position (% of equity)", 0.1, 5.0, d.max_loss_pct * 100, 0.1) / 100
    daily = st.slider("Daily loss shutdown (%)", 0.5, 10.0, d.daily_loss_pct * 100, 0.5) / 100
    max_open = st.number_input("Max open positions", 1, 10, d.max_open_positions)
    min_size = st.number_input("Copy Watcher: min observed buy ($)", 0.0, 1e7, d.min_trade_size_usd, step=10.0)
    min_age = st.number_input("Min token age (hours)", 0.0, 1e5, d.min_token_age_hours)
    min_liq = st.number_input("Min liquidity ($)", 0.0, 1e10, d.min_liquidity_usd, step=1000.0)
    warn_top, max_top = st.slider("Top-10 holder % (review above / reject above)", 0, 100, (int(d.warn_top10_holder_pct * 100), int(d.max_top10_holder_pct * 100)))
    stale = st.number_input("Stale price after (minutes)", 1.0, 1440.0, d.max_stale_minutes)
    stop = st.slider("Proposed stop below entry (%)", 1.0, 50.0, d.stop_pct * 100, 0.5) / 100
    gap = st.slider("Gap buffer assumed beyond stop (%)", 0.0, 30.0, d.gap_buffer_pct * 100, 0.5) / 100
    tp = st.slider("Take profit (%)", 1.0, 200.0, d.take_profit_pct * 100, 1.0) / 100
    fee = st.number_input("Fee per side (bps)", 0.0, 500.0, d.fee_bps)
    slip = st.number_input("Base slippage per side (bps)", 0.0, 500.0, d.base_slippage_bps)
    max_slip = st.number_input("Reject if est. slippage above (bps)", 1.0, 2000.0, d.max_slippage_bps)
    btc_drop = st.slider("CHIEF: BTC 1-hour drop alarm (%)", 0.5, 10.0, d.btc_drop_pct * 100, 0.1) / 100
    with st.expander("⚠️ Post's illustrative figures (aggressive, off by default)"):
        st.caption("The social-media post described 5%, 8% or up to 40% allocations and a 3% market-cap cap. "
                   "They are shown for comparison only; the 1% max-loss rule still caps every position.")
        alloc_label = st.selectbox("Allocation", list(POST_ALLOCATIONS), index=0)
        use_post_mcap = st.checkbox(f"Use the post's {POST_MCAP_CAP:.0%} market-cap cap (default {d.mcap_cap_pct:.1%})", False)
    kill = st.toggle("🛑 KILL SWITCH", value=False, help="Veto every new virtual position.")

settings = Settings(starting_balance=bal, max_loss_pct=max_loss, daily_loss_pct=daily, max_open_positions=int(max_open),
                    min_trade_size_usd=min_size, min_token_age_hours=min_age, min_liquidity_usd=min_liq,
                    warn_top10_holder_pct=warn_top / 100, max_top10_holder_pct=max_top / 100, max_stale_minutes=stale,
                    stop_pct=stop, gap_buffer_pct=gap, take_profit_pct=tp, fee_bps=fee, base_slippage_bps=slip,
                    max_slippage_bps=max_slip, btc_drop_pct=btc_drop, post_allocation=POST_ALLOCATIONS[alloc_label],
                    use_post_mcap_cap=use_post_mcap, kill_switch=kill, acknowledged_alarms=tuple(st.session_state.acked))

if err:
    st.error(f"Could not load data: {err}")
if ds is None:
    st.info("Choose a data source in the sidebar.")
    st.stop()

res = run(ds, settings)
m = res.metrics
summary = agent_summary(res)
if ds.label.startswith("SYNTHETIC"):
    st.warning("Data: **SYNTHETIC DEMO DATA** — invented tokens, wallets and prices for demonstrating the rules. Not real market activity.")
for issue in ds.issues:
    st.warning(issue)
if kill:
    st.error("🛑 KILL SWITCH ON — every new virtual position is vetoed.")

# ---------------------------------------------------------------- headline numbers
c = st.columns(7)
c[0].metric("Virtual start", f"${settings.starting_balance:,.2f}")
c[1].metric("Virtual equity (SIMULATED)", f"${m['ending_equity']:,.2f}", f"{m['net_pnl']:+.2f}")
c[2].metric("Max drawdown", f"{m['max_drawdown']:.2%}")
c[3].metric("Candidates", m["candidates"])
c[4].metric("Paper fills", m["simulated_fills"])
c[5].metric("Rejected / vetoed", f"{m['rejected']} / {m['vetoed']}")
c[6].metric("Human review", m["review"])

# ---------------------------------------------------------------- five rule cards
st.subheader("Five rules")
cols = st.columns(5)
for col, fam in zip(cols, A.FAMILIES):
    roles = [r for r, _, f in A.ROLES if f == fam]
    statuses = [summary[r]["headline"] for r in roles]
    worst = next((s for s in ("VETO", "FAIL", "UNKNOWN", "WARN") if s in statuses), "PASS")
    counts = {}
    for r in roles:
        for k, n in summary[r]["counts"].items():
            counts[k] = counts.get(k, 0) + n
    cnt = " · ".join(f"{k} {n}" for k, n in sorted(counts.items()))
    col.markdown(f"<div class='card' style='border-top:5px solid {COLORS[worst]}'><h4>{fam} {badge(worst)}</h4><p>{RULES[fam]}</p>"
                 f"<p><b>Roles:</b> {', '.join(A.ROLE_NAME[r] for r in roles)}</p><p>{cnt}</p></div>", unsafe_allow_html=True)

# ---------------------------------------------------------------- twelve agent panels
st.subheader("Twelve research roles")
for row in range(3):
    cols = st.columns(4)
    for col, r in zip(cols, range(row * 4 + 1, row * 4 + 5)):
        a = summary[r]
        cnt = " · ".join(f"{k} {n}" for k, n in sorted(a["counts"].items())) or "no activity"
        col.markdown(f"<div class='agent' style='border-left:5px solid {COLORS[a['headline']]}'><div class='f'>{r:02d} · {a['family']}</div>"
                     f"<div class='t'>{a['name']} {badge(a['headline'])}</div><div class='m'>{cnt}</div>"
                     f"<div class='m'>{(a['last'] or '')[:150]}</div></div>", unsafe_allow_html=True)

# ---------------------------------------------------------------- BTC macro widget
st.subheader("BTC macro monitor (CHIEF)")
bl, br = st.columns([3, 2])
with bl:
    import altair as alt
    chart = alt.Chart(ds.btc).mark_line().encode(x=alt.X("timestamp:T", title=None), y=alt.Y("price:Q", scale=alt.Scale(zero=False), title="BTC (SOURCE-DERIVED)"))
    for al in res.alarms:
        chart += alt.Chart(pd.DataFrame({"t": [al["time"]]})).mark_rule(color=COLORS["VETO"], strokeDash=[4, 3]).encode(x="t:T")
    st.altair_chart(chart.properties(height=220), use_container_width=True)
with br:
    last_t = ds.btc["timestamp"].max()
    chg = ds.btc_change(last_t, settings.btc_window_minutes)
    st.metric(f"BTC change, last {settings.btc_window_minutes} min (SOURCE-DERIVED)", f"{chg:+.2%}" if chg is not None else "UNKNOWN")
    if not res.alarms:
        st.success("No BTC drop alarms in this data.")
    for al in res.alarms:
        acked = al["id"] in st.session_state.acked
        st.markdown(f"{badge('VETO' if not acked else 'PASS')} **{al['id']}** — BTC {al['btc_change']:.2%} at {al['time']:%Y-%m-%d %H:%M} UTC"
                    + (" · reviewed" if acked else " · new positions vetoed until reviewed"), unsafe_allow_html=True)
        if not acked and st.button(f"I have reviewed conditions — acknowledge {al['id']}", key=f"ack-{al['id']}"):
            st.session_state.acked.append(al["id"])
            st.rerun()
    if st.session_state.acked and st.button("Reset acknowledgements"):
        st.session_state.acked = []
        st.rerun()

# ---------------------------------------------------------------- tabs
tabs = st.tabs(["Decisions", "Rejected vs approved", "Skipped alerts", "Watchlist", "Paper fills & equity", "Evaluation", "Risk settings", "Exports"])
df = res.decisions_frame()

with tabs[0]:
    st.caption("Every candidate with its status. Open one to see the full 12-role decision trace.")
    st.dataframe(df.drop(columns=[]), use_container_width=True, hide_index=True)
    labels = [f"{d['time']:%m-%d %H:%M} · {d['token']} · {d['status']}" for d in res.decisions]
    pick = st.selectbox("Decision trace", range(len(labels)), format_func=lambda i: labels[i])
    d = res.decisions[pick]
    st.markdown(f"**{d['token']}** — {badge(d['status'])} {d['reason']}", unsafe_allow_html=True)
    st.dataframe(pd.DataFrame([{"#": f["role"], "role": f["name"], "rule": f["family"], "status": f["status"], "finding": f["message"],
                                "values": json.dumps({k: f"{val['value']} [{val['label']}]" for k, val in f["values"].items()}, default=str)}
                               for f in d["trace"]]), use_container_width=True, hide_index=True)


def trace_card(d, title):
    st.markdown(f"#### {title}")
    st.markdown(f"**{d['token']}** at {d['time']:%Y-%m-%d %H:%M} UTC — {d['wallet']} bought ${d['size_observed']:,.0f} → {badge(d['status'])}",
                unsafe_allow_html=True)
    for f in d["trace"]:
        st.markdown(f"{badge(f['status'])} **{f['role']:02d} {f['name']}** — {f['message']}", unsafe_allow_html=True)


with tabs[1]:
    st.caption("Step 4 of the guide: a watcher alert that HOLDER WATCH rejects, next to an approved PAPER candidate with fees and a simulated exit.")
    rej = next((x for x in res.decisions if x["status"] == "REJECTED" and A.ROLE_FAMILY[next((f["role"] for f in x["trace"] if f["status"] in ("FAIL", "UNKNOWN")), 1)] == "HOLDER WATCH"), None) \
        or next((x for x in res.decisions if x["status"] == "REJECTED"), None)
    apr = next((x for x in res.decisions if x["status"] == "APPROVED"), None)
    l, r = st.columns(2)
    with l:
        if rej:
            trace_card(rej, "Rejected")
            if rej.get("counterfactual"):
                st.info(f"Had it been paper-traded anyway: P&L ${rej['counterfactual']['pnl']:+.2f} (SIMULATED counterfactual).")
        else:
            st.write("No rejected candidate with these settings.")
    with r:
        if apr:
            trace_card(apr, "Approved (paper)")
            t = apr["trade"]
            st.success(f"Paper fill {t['entry_fill']:.6g} → exit ({t['exit_reason']}) {t['exit_fill']:.6g}; fees ${t['fees']:.2f}; "
                       f"slippage ${t['slippage_cost']:.2f}; P&L ${t['pnl']:+.2f} (SIMULATED).")
        else:
            st.write("No approved candidate with these settings (check the BTC alarm or kill switch).")

with tabs[2]:
    skipped = [x for x in res.decisions if x["status"] != "APPROVED"]
    st.dataframe(pd.DataFrame([{"time": x["time"], "token": x["token"], "wallet": x["wallet"], "observed $": x["size_observed"],
                                "status": x["status"], "why": x["reason"],
                                "counterfactual P&L (SIMULATED)": (x.get("counterfactual") or {}).get("pnl")} for x in skipped]),
                 use_container_width=True, hide_index=True)

with tabs[3]:
    rows = []
    for tok in ds.tokens["token"]:
        meta, last = ds.token_meta(tok), ds.price_at(tok, ds.end_time())
        show = lambda x, f="{}": "UNKNOWN" if A.missing(x) else f.format(x)
        rows.append({"token": tok, "name": meta["name"], "created": show(meta["created_at"]), "top-10 holders": show(meta["top10_holder_pct"], "{:.0%}"),
                     "holders": show(meta["holder_count"], "{:,.0f}"), "last price": show(None if last is None else last["price"]),
                     "price time": show(None if last is None else last["timestamp"]),
                     "liquidity": show(None if last is None else last["liquidity_usd"], "${:,.0f}"),
                     "market cap": show(None if last is None else last["market_cap_usd"], "${:,.0f}"), "source": meta["source"]})
    st.dataframe(pd.DataFrame(rows), use_container_width=True, hide_index=True)
    st.caption("All values SOURCE-DERIVED from the loaded data. Missing values are shown as UNKNOWN, never filled in.")

with tabs[4]:
    if res.trades:
        st.dataframe(res.trades_frame(), use_container_width=True, hide_index=True)
    else:
        st.write("No paper fills.")
    eq = pd.concat([res.equity_curve.assign(series="Desk (rules on)"), res.baseline_curve.assign(series="Baseline: copy every alert, 5%, no checks")])
    st.line_chart(eq, x="time", y="equity", color="series", height=260)
    st.caption("SIMULATED equity, realized at each paper exit.")

with tabs[5]:
    st.caption("Step 6 of the guide. All figures SIMULATED. Use chronologically unseen historical periods before drawing any conclusion.")
    ev = {k: (round(val, 4) if isinstance(val, float) else val) for k, val in m.items()}
    st.dataframe(pd.DataFrame(list(ev.items()), columns=["metric", "value"]).astype(str), use_container_width=True, hide_index=True)
    st.caption("False-positive warnings: candidates the desk blocked whose counterfactual paper trade would have been profitable.")

with tabs[6]:
    st.json(settings.as_dict())

with tabs[7]:
    st.download_button("Decisions (CSV)", df.to_csv(index=False), "decisions.csv", "text/csv")
    st.download_button("Paper fills (CSV)", res.trades_frame().to_csv(index=False), "paper_fills.csv", "text/csv")
    full = {"label": "PAPER TRADING — SIMULATED", "data": ds.label, "settings": settings.as_dict(), "metrics": m, "alarms": res.alarms,
            "decisions": res.decisions}
    st.download_button("Full decision trace (JSON)", json.dumps(full, default=str, indent=1), "desk_trace.json", "application/json")
