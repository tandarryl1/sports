# 12 Desk Lab: paper-trading research desk

> **PAPER TRADING — NO REAL RETURNS.** This app has no exchange connection, wallet, private-key handling, withdrawal feature or order endpoint. Every fill and every P&L figure is **SIMULATED**. It is educational, not investment advice.

A local Streamlit app built from the guide's five operational rules. It is an original paper-trading version and does not reproduce any social-media trader's system or claimed returns, which have not been independently verified. Twelve deterministic research roles are grouped into five rule families. All risk and sizing rules are plain Python code; no AI model decides anything.

| Rule | Roles | What it enforces (defaults) |
|---|---|---|
| **COPY WATCHER** | 1 Data Ingest, 2 Trader-Activity Watcher | Turns observed wallet **buys ≥ $100** into candidate alerts. Nothing is copy-traded. Price data must be fresh (≤ 15 min) and complete. |
| **HOLDER WATCH** | 3 Token-Age Checker, 4 Holder Checker, 5 Liquidity Checker | Token age ≥ 72h, top-10 holders ≤ 50% (warn above 35%), ≥ 200 holders, liquidity ≥ $50k. Missing data is **UNKNOWN**, which rejects the candidate. A warning sends it to **human review**. A token is never called safe or fraudulent. |
| **SIZER** | 6 Momentum Analyst, 7 Slippage Estimator, 8 Position-Sizing Calculator | Size is set so a stop-out loses **≤ 1% of virtual equity**, counting the stop, a 5% gap buffer, fees and entry/exit slippage. Size is also capped at 1% of pool liquidity and 0.1% of market cap. Estimated slippage over 150 bps (a liquidity gap) rejects the candidate. |
| **GUARD** | 9 Portfolio Risk Guard, 11 Paper Order Simulator | **One open position**, a **3% daily loss shutdown** and a **kill switch**. Entries fill 5 minutes after the alert at the next observed price plus slippage. Exits: stop (10%), take profit (20%) or 6h time exit. A stop fills at the first observed price at or below it, **even if that is far below the stop**. A candidate with missing risk assumptions is rejected. |
| **CHIEF** | 10 BTC Macro Monitor, 12 Audit Reviewer | **BTC −2.5% within an hour** raises an alarm, and new positions are vetoed until an operator acknowledges it. The auditor checks that every decision has a complete trace and that every value is labelled SOURCE-DERIVED or SIMULATED. |

The post's 5% / 8% / 40% allocations and its 3%-of-market-cap cap appear only as **illustrative toggles, off by default**. Even when switched on, the 1% max-loss rule still caps every position.

## Setup
Requires Python 3.11+.
```sh
cd desk
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m pytest -q                                    # 1. run the offline tests first
python demo.py                                         # 2. command-line run: decisions, rejected vs approved trace, metrics
streamlit run app.py                                   # 3. dashboard at http://localhost:8501
```

## Data
The default dataset is **synthetic and labelled** (`desklab/synthetic.py`, written to `data/synthetic/`, every row `source = SYNTHETIC-DEMO`). Its scenarios:

| Token | What happens |
|---|---|
| ALPHA | Approved, take profit. |
| RUGX | Rejected: 3h old, 81% held by the top 10, $12k liquidity. |
| NOHOLD | Rejected: holder data UNKNOWN. |
| STALE | Rejected: stale price. |
| BETA | Vetoed by the BTC alarm. |
| GAMMA | Approved, then gaps through its stop and loses more than the planned 1%. |
| DELTA | Sent to human review. |
| EPSILON | Approved, time exit. |
| ZETA | Vetoed: one position already open. |
| Small buys and sells | Skipped. |

To use your own data, upload four CSVs in the sidebar or point it at a folder. Timestamps are UTC ISO; empty cells stay UNKNOWN and are never filled in:

| File | Columns |
|---|---|
| `prices.csv` | timestamp, token, price, volume_1h_usd, liquidity_usd, market_cap_usd, source |
| `tokens.csv` | token, name, created_at, top10_holder_pct, holder_count, as_of, source |
| `activity.csv` | timestamp, wallet_label, token, side, size_usd, evidence_url, source |
| `btc.csv` | timestamp, price, source |

Only use wallet activity that is publicly observable and that you are allowed to use. Don't invent activity, trades or profits.

## Evaluating an experiment
The **Evaluation** tab and `demo.py` report SIMULATED metrics:
- candidates, rejected, vetoed, review and skipped counts, and simulated fills;
- average win and loss, net P&L after fees and slippage, and max drawdown;
- **false-positive warnings**: blocked candidates whose counterfactual paper trade would have been profitable;
- a **baseline** that copies every alert at 5% of equity with no checks.

Evaluate on chronologically unseen periods, and never present simulated profits as live results.

## Tests (`tests/test_rules.py`)
- stale price data;
- missing holder metrics (UNKNOWN) and concentration review;
- excessive size (40% allocation capped by the 1% rule);
- market-cap limit, and liquidity gaps (illiquid pool, slippage over the limit);
- adverse stop fills (gap through the stop);
- BTC macro alarm, vetoing until acknowledged;
- kill switch and daily loss shutdown;
- one open position, missing risk assumptions, and the copy-watcher threshold;
- labelled values and the synthetic scenarios;
- a scan confirming no live-trading code exists in the package.

Tiny, illiquid crypto assets are vulnerable to manipulation, sudden gaps and liquidity failures. Copying a wallet and applying stop rules cannot guarantee returns.
