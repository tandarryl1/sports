"""Tests for the Robinhood executor's logic (no network). Run: python3 -m unittest discover robinhood"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from trader import decide_orders, sync_state  # noqa: E402


def plan(sym, action, weight=0.0, close=100.0, stop=None, setup="TREND_UP"):
    return {"symbol": sym, "action": action, "weight": weight, "close": close, "stop": stop, "setup": setup, "reason": action.lower()}


class FakeBroker:
    def __init__(self, holdings=None, orders=None):
        self._h, self._o, self.cancelled = holdings or {}, orders or {}, []

    def holdings(self):
        return self._h

    def order_info(self, oid):
        return self._o.get(oid, {})

    def cancel(self, oid):
        self.cancelled.append(oid)


class DecideOrders(unittest.TestCase):
    def test_buy_uses_half_kelly_weight_of_the_sleeve(self):
        orders, _ = decide_orders([plan("SPY", "BUY", 0.5, stop=95), plan("QQQ", "FLAT")], {"positions": {}}, 10000, 10000)
        self.assertEqual(orders, [{"kind": "buy_dollars", "symbol": "SPY", "dollars": 2500.0, "stop": 95, "setup": "TREND_UP", "weight": 0.5}])

    def test_no_orders_without_a_confident_signal(self):
        plans = [plan("SPY", "FLAT"), plan("QQQ", "SKIP"), plan("IWM", "HOLD", 0.3, stop=90)]
        orders, notes = decide_orders(plans, {"positions": {}}, 10000, 10000)
        self.assertEqual(orders, [])
        self.assertTrue(any("mid-trade" in n for n in notes))

    def test_sell_only_bot_shares_and_cancel_its_stop(self):
        state = {"positions": {"AAPL": {"qty": 3.5, "stop_order_id": "s1", "stop_price": 180}}}
        orders, _ = decide_orders([plan("AAPL", "SELL")], state, 10000, 0)
        self.assertEqual(orders[0]["kind"], "sell")
        self.assertEqual(orders[0]["qty"], 3.5)
        self.assertEqual(orders[0]["cancel"], "s1")

    def test_buying_power_caps_and_sells_come_first(self):
        state = {"positions": {"MSFT": {"qty": 10, "stop_order_id": None}}}
        plans = [plan("SPY", "BUY", 1.0, stop=90), plan("MSFT", "SELL", close=50)]
        orders, _ = decide_orders(plans, state, 2000, 100, max_order=None)
        self.assertEqual([o["kind"] for o in orders], ["sell", "buy_dollars"])
        self.assertEqual(orders[1]["dollars"], 600.0)  # $100 cash + $500 from the sale, under the $1,000 sleeve

    def test_whole_share_entry(self):
        orders, _ = decide_orders([plan("NVDA", "BUY", 0.7, close=900, stop=850)], {"positions": {}}, 3000, 3000, whole_shares=True)
        self.assertEqual(orders[0]["kind"], "buy_shares")
        self.assertEqual(orders[0]["shares"], 2)
        orders, notes = decide_orders([plan("NVDA", "BUY", 0.2, close=900, stop=850)], {"positions": {}}, 3000, 3000, whole_shares=True)
        self.assertEqual(orders, [])
        self.assertIn("less than one share", notes[0])

    def test_trailing_stop_only_moves_up(self):
        state = {"positions": {"SPY": {"qty": 4, "stop_order_id": "s1", "stop_price": 500}}}
        orders, _ = decide_orders([plan("SPY", "HOLD", 0.5, stop=510)], state, 10000, 0, whole_shares=True)
        self.assertEqual(orders, [{"kind": "set_stop", "symbol": "SPY", "qty": 4, "stop": 510, "cancel": "s1"}])
        orders, _ = decide_orders([plan("SPY", "HOLD", 0.5, stop=490)], state, 10000, 0, whole_shares=True)
        self.assertEqual(orders, [])

    def test_pending_entry_waits(self):
        state = {"positions": {"SPY": {"qty": 0, "entry_order_id": "e1"}}}
        orders, notes = decide_orders([plan("SPY", "SELL")], state, 10000, 0)
        self.assertEqual(orders, [])
        self.assertIn("pending", notes[0])


class SyncState(unittest.TestCase):
    def test_entry_fill_and_manual_sell(self):
        state = {"positions": {"SPY": {"qty": 0, "entry_order_id": "e1"}, "QQQ": {"qty": 5, "entry_order_id": None}}}
        b = FakeBroker({"SPY": 2.5, "QQQ": 3}, {"e1": {"state": "filled", "cumulative_quantity": "2.5", "average_price": "500"}})
        sync_state(state, b, log=lambda *_: None)
        self.assertEqual(state["positions"]["SPY"]["qty"], 2.5)
        self.assertIsNone(state["positions"]["SPY"]["entry_order_id"])
        self.assertEqual(state["positions"]["QQQ"]["qty"], 3)  # you sold 2 by hand; the bot only manages 3

    def test_cancelled_entry_and_stop_fill_clear_position(self):
        state = {"positions": {"SPY": {"qty": 0, "entry_order_id": "e1"}, "AAPL": {"qty": 4, "stop_order_id": "s1"}}}
        b = FakeBroker({}, {"e1": {"state": "cancelled", "cumulative_quantity": "0"}, "s1": {"state": "filled", "cumulative_quantity": "4"}})
        sync_state(state, b, log=lambda *_: None)
        self.assertEqual(state["positions"], {})

    def test_dry_sync_sends_nothing(self):
        state = {"positions": {"AAPL": {"qty": 4, "stop_order_id": "s1"}}}
        b = FakeBroker({}, {"s1": {"state": "confirmed"}})
        sync_state(state, b, log=lambda *_: None, dry=True)
        self.assertEqual(b.cancelled, [])
        sync_state({"positions": {"AAPL": {"qty": 4, "stop_order_id": "s1"}}}, b, log=lambda *_: None)
        self.assertEqual(b.cancelled, ["s1"])


if __name__ == "__main__":
    unittest.main()
