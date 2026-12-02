#!/usr/bin/env python3
"""
Robinhood executor for the HMM regime stock bot.

Runs `node scripts/hmm-stocks.mjs` to get today's plan (regime, 80% confidence gate, Half-Kelly
weight per ticker), compares it with what the bot holds at Robinhood, and places the orders
needed to match it. Long-only: Robinhood can't short stocks.

    python robinhood/trader.py                        # dry run: log in, show what it WOULD do
    python robinhood/trader.py --offline              # dry run with no login (assumes an empty account)
    python robinhood/trader.py --live --capital 5000  # place real orders, using at most $5,000

SAFETY
  * Dry run unless --live is given. --live also requires --capital (the most the bot may use).
  * Uses the unofficial robin_stocks library. Robinhood has no official stock API; it can change
    without notice, and Robinhood may restrict accounts it sees as automated. Use at your own risk.
  * Live orders are only sent during regular market hours (not in the first 5 or last 15 minutes).
  * The bot only ever sells shares it bought itself (tracked in robinhood/state.json), so shares
    you already own in the same tickers are never touched.

Login: set RH_USERNAME and RH_PASSWORD (and RH_MFA_SECRET if you use an authenticator app; it is
the setup key Robinhood showed when you enabled 2FA). Otherwise you are prompted. Robinhood may ask
you to approve the first login in its app; the session is then saved by robin_stocks.
"""
import argparse
import datetime as dt
import json
import math
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STATE_PATH = os.path.join(HERE, "state.json")
LOG_PATH = os.path.join(HERE, "trades.log")
PLAN_PATH = os.path.join(HERE, "plan.json")

TERMINAL_BAD = {"cancelled", "canceled", "rejected", "failed"}
EXIT_ACTIONS = {"SELL", "FLAT", "SKIP"}


# ---------------------------------------------------------------- pure logic (tested)
def load_state(path=STATE_PATH):
    if os.path.exists(path):
        with open(path) as f:
            return json.load(f)
    return {"positions": {}}


def save_state(state, path=STATE_PATH):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def sync_state(state, broker, log=print, dry=False):
    """Update bot positions from the broker: fills of entry orders, triggered stops, manual sells.
    With dry=True nothing is sent to the broker (only read)."""
    holdings = broker.holdings()
    for sym in list(state["positions"]):
        pos = state["positions"][sym]
        if pos.get("entry_order_id"):
            info = broker.order_info(pos["entry_order_id"])
            st, filled = info.get("state"), float(info.get("cumulative_quantity") or 0)
            if st == "filled" or (st in TERMINAL_BAD and filled > 0):
                pos["qty"], pos["entry_price"] = filled, float(info.get("average_price") or 0) or None
                pos["entry_order_id"] = None
                log(f"{sym}: entry filled, {filled:g} shares")
            elif st in TERMINAL_BAD:
                log(f"{sym}: entry order {st}, nothing bought")
                del state["positions"][sym]
                continue
        if pos.get("stop_order_id"):
            info = broker.order_info(pos["stop_order_id"])
            st = info.get("state")
            if st == "filled":
                log(f"{sym}: stop-loss filled at {info.get('average_price')}")
                pos["qty"] = max(0.0, pos["qty"] - float(info.get("cumulative_quantity") or 0))
                pos["stop_order_id"] = None
            elif st in TERMINAL_BAD:
                pos["stop_order_id"], pos["stop_price"] = None, None
        if not pos.get("entry_order_id"):
            held = holdings.get(sym, 0.0)
            if pos["qty"] > held + 1e-9:
                log(f"{sym}: bot thought it held {pos['qty']:g} but the account has {held:g}; using {held:g}")
                pos["qty"] = held
            if pos["qty"] <= 1e-9:
                if pos.get("stop_order_id") and not dry:
                    broker.cancel(pos["stop_order_id"])
                del state["positions"][sym]
    return holdings


def decide_orders(plans, state, capital, buying_power, whole_shares=False, max_order=None):
    """
    Orders needed to bring the bot's positions in line with the plan.
    Each ticker gets an equal sleeve of `capital`; the plan's Half-Kelly weight is the share of the
    sleeve to hold. Returns (orders, notes).
    """
    orders, notes = [], []
    sleeve = capital / max(1, len(plans))
    cash = buying_power
    # sells first so they can free cash
    for p in sorted(plans, key=lambda p: p["action"] not in EXIT_ACTIONS):
        sym, action = p["symbol"], p["action"]
        pos = state["positions"].get(sym)
        qty = pos["qty"] if pos else 0.0
        if pos and pos.get("entry_order_id"):
            notes.append(f"{sym}: entry order still pending; waiting")
            continue
        if action in EXIT_ACTIONS and qty > 0:
            orders.append({"kind": "sell", "symbol": sym, "qty": qty, "cancel": pos.get("stop_order_id"),
                           "reason": p.get("reason")})
            cash += qty * p["close"]
        elif action == "BUY" and qty == 0:
            dollars = sleeve * p["weight"]
            if max_order:
                dollars = min(dollars, max_order)
            dollars = min(dollars, cash)
            if whole_shares:
                shares = math.floor(dollars / p["close"])
                if shares < 1:
                    notes.append(f"{sym}: BUY signal but ${dollars:,.2f} is less than one share (${p['close']:,.2f})")
                    continue
                orders.append({"kind": "buy_shares", "symbol": sym, "shares": shares, "stop": round(p["stop"], 2),
                               "setup": p.get("setup"), "est_cost": shares * p["close"], "weight": p["weight"]})
                cash -= shares * p["close"]
            else:
                dollars = math.floor(dollars * 100) / 100
                if dollars < 1:
                    notes.append(f"{sym}: BUY signal but the Half-Kelly amount (${dollars:,.2f}) is under Robinhood's $1 minimum")
                    continue
                orders.append({"kind": "buy_dollars", "symbol": sym, "dollars": dollars, "stop": round(p["stop"], 2),
                               "setup": p.get("setup"), "weight": p["weight"]})
                cash -= dollars
        elif action in ("HOLD", "BUY") and qty > 0:
            new_stop = round(max(p.get("stop") or 0, pos.get("stop_price") or 0), 2)
            pos_stop_change = pos.get("stop_price") is None or new_stop > (pos.get("stop_price") or 0) + 0.005
            if whole_shares and math.floor(qty) >= 1 and pos_stop_change:
                orders.append({"kind": "set_stop", "symbol": sym, "qty": math.floor(qty), "stop": new_stop,
                               "cancel": pos.get("stop_order_id")})
            elif not whole_shares:
                pos["stop_price"] = new_stop  # enforced on the close by the plan (stopMode "close")
        elif action == "HOLD" and qty == 0:
            notes.append(f"{sym}: model is mid-trade but the bot holds none (it only enters on fresh signals)")
    for sym in state["positions"]:
        if sym not in {p["symbol"] for p in plans}:
            notes.append(f"{sym}: bot position not in today's plan; left alone")
    return orders, notes


# ---------------------------------------------------------------- broker
class RobinhoodBroker:
    def __init__(self):
        import robin_stocks.robinhood as r
        self.r = r

    def login(self):
        user, pw = os.environ.get("RH_USERNAME"), os.environ.get("RH_PASSWORD")
        mfa = None
        if os.environ.get("RH_MFA_SECRET"):
            import pyotp
            mfa = pyotp.TOTP(os.environ["RH_MFA_SECRET"]).now()
        self.r.login(username=user, password=pw, mfa_code=mfa, store_session=True)

    def market_window(self):
        h = self.r.markets.get_market_today_hours("XNYS")
        if not h or not h.get("is_open"):
            return False, "market closed today"
        now = dt.datetime.now(dt.timezone.utc)
        opens = dt.datetime.fromisoformat(h["opens_at"].replace("Z", "+00:00"))
        closes = dt.datetime.fromisoformat(h["closes_at"].replace("Z", "+00:00"))
        if now < opens + dt.timedelta(minutes=5):
            return False, f"market opens at {opens:%H:%M} UTC (+5 min)"
        if now > closes - dt.timedelta(minutes=15):
            return False, "too close to (or after) the close"
        return True, "open"

    def equity(self):
        p = self.r.profiles.load_portfolio_profile()
        vals = [float(p[k]) for k in ("equity", "extended_hours_equity") if p.get(k)]
        return max(vals) if vals else 0.0

    def buying_power(self):
        return float(self.r.profiles.load_account_profile(info="buying_power") or 0)

    def holdings(self):
        return {s: float(h["quantity"]) for s, h in (self.r.account.build_holdings() or {}).items()}

    def order_info(self, oid):
        return self.r.orders.get_stock_order_info(oid) or {}

    def cancel(self, oid):
        self.r.orders.cancel_stock_order(oid)
        for _ in range(10):
            if self.order_info(oid).get("state") in TERMINAL_BAD | {"filled"}:
                return
            time.sleep(1)

    def buy_dollars(self, sym, dollars):
        return self.r.orders.order_buy_fractional_by_price(sym, dollars, timeInForce="gfd")

    def buy_shares(self, sym, shares):
        return self.r.orders.order_buy_market(sym, shares, timeInForce="gfd")

    def sell(self, sym, qty):
        return self.r.orders.order_sell_fractional_by_quantity(sym, qty, timeInForce="gfd")

    def stop_loss(self, sym, qty, stop):
        return self.r.orders.order_sell_stop_loss(sym, qty, stop, timeInForce="gtc")


class OfflineBroker:
    """No login: an empty account with the given buying power. For dry runs and tests."""
    def __init__(self, buying_power=0.0):
        self._bp = buying_power

    def holdings(self):
        return {}

    def buying_power(self):
        return self._bp

    def equity(self):
        return self._bp

    def order_info(self, oid):
        return {}


# ---------------------------------------------------------------- execution
def log_event(event):
    event = {"time": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), **event}
    with open(LOG_PATH, "a") as f:
        f.write(json.dumps(event) + "\n")


def execute(orders, state, broker, whole_shares):
    for o in orders:
        sym = o["symbol"]
        try:
            if o["kind"] == "sell":
                if o.get("cancel"):
                    broker.cancel(o["cancel"])
                resp = broker.sell(sym, o["qty"])
                ok = bool(resp and resp.get("id"))
                if ok:
                    del state["positions"][sym]
            elif o["kind"] in ("buy_dollars", "buy_shares"):
                resp = broker.buy_dollars(sym, o["dollars"]) if o["kind"] == "buy_dollars" else broker.buy_shares(sym, o["shares"])
                ok = bool(resp and resp.get("id"))
                if ok:
                    state["positions"][sym] = {"qty": 0.0, "entry_order_id": resp["id"], "stop_price": o["stop"],
                                               "stop_order_id": None, "setup": o.get("setup"),
                                               "opened": dt.date.today().isoformat()}
            elif o["kind"] == "set_stop":
                if o.get("cancel"):
                    broker.cancel(o["cancel"])
                resp = broker.stop_loss(sym, o["qty"], o["stop"])
                ok = bool(resp and resp.get("id"))
                pos = state["positions"][sym]
                pos["stop_order_id"], pos["stop_price"] = (resp["id"], o["stop"]) if ok else (None, pos.get("stop_price"))
            print(f"  {'SENT ' if ok else 'FAILED'} {describe(o)}" + ("" if ok else f"  -> {resp}"))
            log_event({"order": o, "ok": ok, "response_id": (resp or {}).get("id"), "error": None if ok else str(resp)})
        except Exception as e:  # keep going with the other tickers
            print(f"  ERROR  {describe(o)}: {e}")
            log_event({"order": o, "ok": False, "error": str(e)})
        save_state(state)
    # whole-share entries: place the protective stop once filled
    if whole_shares:
        time.sleep(5)
        sync_state(state, broker)
        for sym, pos in state["positions"].items():
            if pos["qty"] >= 1 and not pos.get("stop_order_id") and pos.get("stop_price"):
                execute([{"kind": "set_stop", "symbol": sym, "qty": math.floor(pos["qty"]), "stop": pos["stop_price"]}],
                        state, broker, False)


def describe(o):
    k = o["kind"]
    if k == "sell":
        return f"SELL {o['symbol']} {o['qty']:g} sh  ({o.get('reason')})"
    if k == "buy_dollars":
        return f"BUY  {o['symbol']} ${o['dollars']:,.2f} (fractional, market)  weight {o['weight']:.0%}  stop {o['stop']}  [{o.get('setup')}]"
    if k == "buy_shares":
        return f"BUY  {o['symbol']} {o['shares']} sh (market, ~${o['est_cost']:,.0f})  weight {o['weight']:.0%}  stop {o['stop']}  [{o.get('setup')}]"
    if k == "set_stop":
        return f"STOP {o['symbol']} {o['qty']} sh  stop-loss GTC at {o['stop']}"
    return str(o)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--live", action="store_true", help="place real orders (default: dry run)")
    ap.add_argument("--capital", type=float, help="most dollars the bot may use (required with --live)")
    ap.add_argument("--max-order", type=float, help="cap on any single buy, in dollars")
    ap.add_argument("--tickers", help="comma-separated, default: SPY,QQQ,IWM,AAPL,MSFT,NVDA,AMZN,GOOGL,META,TSLA")
    ap.add_argument("--whole-shares", action="store_true", help="buy whole shares and keep real GTC stop-loss orders at Robinhood")
    ap.add_argument("--plan", help="use an existing plan.json instead of running the model")
    ap.add_argument("--offline", action="store_true", help="dry run without logging in")
    a = ap.parse_args()

    if a.live and not a.capital:
        sys.exit("--live needs --capital (the most the bot may use).")
    if a.live and a.offline:
        sys.exit("--live and --offline don't mix.")

    if a.plan:
        plan_path = a.plan
    else:
        plan_path = PLAN_PATH
        cmd = ["node", os.path.join(ROOT, "scripts", "hmm-stocks.mjs"), "--out", plan_path,
               "--stop-mode", "intrabar" if a.whole_shares else "close"]
        if a.tickers:
            cmd += ["--tickers", a.tickers]
        subprocess.run(cmd, check=True, cwd=ROOT)
    with open(plan_path) as f:
        plan = json.load(f)
    plans = plan["plans"]
    if not plans:
        sys.exit("Empty plan.")
    age_h = (dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(plan["generated"].replace("Z", "+00:00"))).total_seconds() / 3600
    if a.live and age_h > 12:
        sys.exit(f"Plan is {age_h:.0f}h old; regenerate it before trading live.")

    state = load_state()
    if a.offline:
        broker = OfflineBroker(a.capital or 10000)
    else:
        broker = RobinhoodBroker()
        broker.login()
    sync_state(state, broker, dry=not a.live)
    equity, bp = broker.equity(), broker.buying_power()
    capital = min(a.capital, equity) if a.capital else equity
    print(f"\nAccount equity ${equity:,.2f}, buying power ${bp:,.2f}; bot capital ${capital:,.2f} "
          f"(${capital / len(plans):,.2f} per ticker x {len(plans)})")

    orders, notes = decide_orders(plans, state, capital, bp, whole_shares=a.whole_shares, max_order=a.max_order)
    for n in notes:
        print("  note:", n)
    if not orders:
        print("  No orders needed.")
    if not a.live:
        for o in orders:
            print("  DRY RUN", describe(o))
        print("\nDry run: nothing was sent. Add --live --capital N to trade.")
        return
    ok, why = broker.market_window()
    if not ok:
        print(f"\nNot trading: {why}. Run again during regular market hours.")
        save_state(state)
        return
    execute(orders, state, broker, a.whole_shares)
    save_state(state)


if __name__ == "__main__":
    main()
