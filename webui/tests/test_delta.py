"""Delta engine safety checks, against a fake Delta (no network, no keys)."""
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from delta import auto, engine
from delta.client import DeltaError


class FakeDelta:
    """Answers the endpoints the engine uses. BTCUSD at 50000, 1 contract = 0.001 BTC."""

    def __init__(self, env="demo", **kw):
        self.env = env
        self.positions, self.orders, self.sent = [], [], []
        self.balance = 1000.0
        self.attach_stop = True
        self.fail_post = None

    def get(self, path, query=None, auth=True):
        if path.startswith("/v2/products/"):
            return {"result": {"id": 84, "contract_value": "0.001", "tick_size": "0.5", "state": "live",
                               "default_leverage": "10"}}
        if path.startswith("/v2/tickers/"):
            return {"result": {"close": "50000", "mark_price": "50000"}}
        if path == "/v2/wallet/balances":
            return {"result": [{"asset_symbol": "USD", "balance": str(self.balance), "available_balance": str(self.balance)}]}
        if path == "/v2/positions/margined":
            return {"result": self.positions}
        if path == "/v2/orders":
            return {"result": self.orders}
        if path.startswith("/v2/orders/client_order_id/"):
            coid = path.rsplit("/", 1)[1]
            hit = [s for s in self.sent if s.get("client_order_id") == coid]
            if not hit:
                raise DeltaError("not found", http=404)
            return {"result": {"id": 1, "state": "closed", "client_order_id": coid}}
        raise AssertionError(path)

    def request(self, method, path, query=None, body=None, auth=True):
        if method == "GET":
            return self.get(path, query, auth)
        if path.endswith("/orders/leverage"):
            return {"result": {"leverage": body["leverage"]}}
        if path == "/v2/orders":
            self.sent.append(body)
            if self.fail_post:
                raise self.fail_post
            if body.get("bracket_stop_loss_price") and self.attach_stop:
                self.orders.append({"id": 2, "stop_order_type": "stop_loss_order", "state": "pending",
                                    "side": "sell" if body["side"] == "buy" else "buy", "size": body["size"],
                                    "product_symbol": "BTCUSD"})
            if not body.get("reduce_only"):
                self.positions.append({"product_symbol": "BTCUSD", "product_id": 84, "size": body["size"] * (1 if body["side"] == "buy" else -1),
                                       "entry_price": "50000", "mark_price": "50000", "unrealized_pnl": "0", "margin": "5"})
            else:
                self.positions = []
            return {"result": {"id": 1, "state": "closed", "average_fill_price": "50000"}}
        return {"result": {}}


class EngineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.fake = FakeDelta()
        self.patches = [mock.patch.object(engine, "SETTINGS", d / "s.json"), mock.patch.object(engine, "LOG", d / "o.jsonl"),
                        mock.patch.object(engine, "Client", lambda env="demo", **k: self.fake),
                        mock.patch.object(engine, "STOP_CHECK_S", 0.2), mock.patch.object(engine.time, "sleep", lambda s: None)]
        for p in self.patches:
            p.start()
        engine._products.clear()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_sizes_from_risk_with_fees(self):
        p = engine.check("demo", "BTCUSD", "buy", stop=49500, risk_usd=10)
        # risk allows 17 contracts, but the $500 size limit fits only 10 ($50 each): shrunk, not refused
        self.assertTrue(p["ok"], p["errors"])
        self.assertEqual(p["contracts"], 10)
        engine.set_limits("demo", {"max_notional_usd": 5000})
        p = engine.check("demo", "BTCUSD", "buy", stop=49500, risk_usd=10)
        # per contract: 500 x 0.001 = 0.50 + fees 2 x 0.00059 x 50 = 0.059 -> 0.559; 10 // 0.559 = 17
        self.assertEqual(p["contracts"], 17)
        self.assertLessEqual(p["risk_usd"], 10)

    def test_stop_required_and_right_side(self):
        self.assertFalse(engine.check("demo", "BTCUSD", "buy", stop=None)["ok"])
        p = engine.check("demo", "BTCUSD", "buy", stop=50500)
        self.assertFalse(p["ok"])
        self.assertIn("wrong side", " ".join(p["errors"]))
        p = engine.check("demo", "BTCUSD", "sell", stop=50500, target=50600)
        self.assertIn("Target", " ".join(p["errors"]))

    def test_risk_and_size_limits(self):
        p = engine.check("demo", "BTCUSD", "buy", stop=49500, contracts=30)    # 30 x 0.559 = 16.8 > 10
        self.assertIn("over your $10.00 per trade", " ".join(p["errors"]))
        engine.set_limits("demo", {"max_notional_usd": 100, "max_risk_usd": 100})
        p = engine.check("demo", "BTCUSD", "buy", stop=49500, contracts=3)     # $150 > $100
        self.assertIn("Size $150", " ".join(p["errors"]))

    def test_market_not_allowed(self):
        engine.set_limits("demo", {"markets": ["ETHUSD"]})
        self.assertFalse(engine.check("demo", "BTCUSD", "buy", stop=49500)["ok"])

    def test_live_locked(self):
        p = engine.check("live", "BTCUSD", "buy", stop=49500)
        self.assertIn("Live trading is locked", " ".join(p["errors"]))
        r = engine.place("live", "BTCUSD", "buy", stop=49500)
        self.assertEqual(r["status"], "refused")
        self.assertEqual(self.fake.sent, [])

    def test_kill_switch_blocks(self):
        engine.set_kill("demo", True)
        r = engine.place("demo", "BTCUSD", "buy", stop=49500)
        self.assertEqual(r["status"], "refused")
        self.assertEqual(self.fake.sent, [])

    def test_daily_loss_and_trade_count(self):
        engine.account("demo")                     # sets the day's starting equity at 1000
        self.fake.balance = 965
        p = engine.check("demo", "BTCUSD", "buy", stop=49500)
        self.assertIn("Today's loss", " ".join(p["errors"]))
        self.fake.balance = 1000
        engine.set_limits("demo", {"max_trades_per_day": 1, "max_open_positions": 6})
        self.assertEqual(engine.place("demo", "BTCUSD", "buy", stop=49500)["status"], "placed")
        self.fake.positions = []
        p = engine.check("demo", "BTCUSD", "buy", stop=49500)
        self.assertIn("Already 1 trades today", " ".join(p["errors"]))

    def test_place_sends_bracket_and_one_position_per_market(self):
        r = engine.place("demo", "BTCUSD", "buy", stop=49500, target=51000)
        self.assertEqual(r["status"], "placed")
        self.assertTrue(r["stop_on_delta"])
        b = self.fake.sent[0]
        self.assertEqual((b["bracket_stop_loss_price"], b["bracket_take_profit_price"], b["order_type"]),
                         ("49500.0", "51000.0", "market_order"))
        self.assertTrue(b["client_order_id"].startswith("tiyaa-"))
        r2 = engine.place("demo", "BTCUSD", "buy", stop=49500)
        self.assertEqual(r2["status"], "refused")
        self.assertIn("one position per market", r2["msg"])

    def test_no_stop_on_delta_closes_position(self):
        self.fake.attach_stop = False
        r = engine.place("demo", "BTCUSD", "buy", stop=49500)
        self.assertFalse(r["stop_on_delta"])
        self.assertTrue(self.fake.sent[-1].get("reduce_only"))
        self.assertEqual(self.fake.positions, [])

    def test_lost_answer_is_looked_up_not_resent(self):
        self.fake.fail_post = DeltaError("timeout", code="timeout", ambiguous=True)
        r = engine.place("demo", "BTCUSD", "buy", stop=49500)
        self.assertEqual(r["status"], "placed")                 # found on Delta by its client_order_id
        self.assertEqual(len([s for s in self.fake.sent if not s.get("reduce_only")]), 1)

    def test_fixed_id_is_not_sent_twice(self):
        engine.place("demo", "BTCUSD", "buy", stop=49500, coid="tiyaa-a-fixed")
        self.fake.positions = []
        r = engine.place("demo", "BTCUSD", "buy", stop=49500, coid="tiyaa-a-fixed")
        self.assertEqual(r["status"], "duplicate")

    def test_auto_needs_a_passing_strategy(self):
        with mock.patch.object(auto, "_verdict", lambda k, m=None: ("fails", "not shown to work")):
            with self.assertRaises(ValueError):
                auto.set_auto("demo", "pd_bull", "BTCUSD", True)
        with mock.patch.object(auto, "_verdict", lambda k, m=None: ("passes", "passes")):
            a = auto.set_auto("demo", "pd_bull", "BTCUSD", True)
            self.assertTrue(a["pd_bull|BTCUSD"]["on"])
            with self.assertRaises(ValueError):
                auto.set_auto("live", "pd_bull", "BTCUSD", True)

    def test_trial_only_on_demo(self):
        with mock.patch.object(auto, "_verdict", lambda k, m=None: ("fails", "not shown to work")), \
                mock.patch.object(auto, "params_for", lambda k: {"rr": 3.0}), \
                mock.patch.object(auto, "_module", lambda n: mock.Mock(TIMEFRAME="1h")):
            a = auto.set_auto("demo", "pd_bull", "BTCUSD", True, trial=True)
            self.assertTrue(a["pd_bull|BTCUSD"]["trial"])
            self.assertEqual(a["pd_bull|BTCUSD"]["params"], {"rr": 3.0})
            with self.assertRaises(ValueError):
                auto.set_auto("live", "pd_bull", "BTCUSD", True, trial=True)
            a = auto.set_auto("demo", "pd_bull", "ETHUSD", True, mode="alert")     # alerts need no pass
            self.assertEqual(a["pd_bull|ETHUSD"]["mode"], "alert")

    def _run_step(self, sig, cfg, positions):
        import types
        import pandas as pd
        idx = pd.date_range("2026-10-01", periods=1500, freq="1h", tz="UTC")
        df = pd.DataFrame({"open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0}, index=idx)
        sig = sig.reindex(idx) if sig is not None else None
        self.fake.positions = positions
        mod = types.SimpleNamespace(PARAMS={"max_bars": 24}, signals=lambda d, p: sig if sig is not None else
                                    pd.DataFrame({"side": 0, "stop": float("nan"), "exit": True}, index=idx))
        with mock.patch.object(auto, "_candles", lambda c, s, tf="1h", bars=None: df), \
                mock.patch.object(auto, "Client", lambda env: self.fake), \
                mock.patch.object(auto, "_module", lambda n: mod), mock.patch.object(auto, "_notify", lambda *a: None):
            return auto.step("demo", "x", "BTCUSD", cfg), idx

    def test_runner_never_closes_a_position_it_did_not_open(self):
        what, _ = self._run_step(None, {"opened_bar": None}, [{"product_symbol": "BTCUSD", "product_id": 84, "size": 3,
                                 "entry_price": "50000", "mark_price": "50000", "unrealized_pnl": "0", "margin": "5"}])
        self.assertEqual(what, "no signal")
        self.assertEqual(self.fake.sent, [])

    def test_alert_mode_sends_no_order_and_queues_a_ticket(self):
        import pandas as pd
        idx = pd.date_range("2026-10-01", periods=1500, freq="1h", tz="UTC")
        sig = pd.DataFrame({"side": 0, "stop": float("nan"), "target": float("nan")}, index=idx)
        sig.iloc[-1] = [1, 49500.0, 51000.0]
        what, _ = self._run_step(sig, {"mode": "alert"}, [])
        self.assertEqual(what, "alert: buy")
        self.assertEqual(self.fake.sent, [])
        with mock.patch.object(auto.time, "time", lambda: pd.Timestamp(idx[-1]).timestamp() + 60):
            waiting = auto.signals("demo")
            self.assertEqual(len(waiting), 1)
            r = auto.take_signal("demo", waiting[0]["id"], place=True, risk_usd=5)
        self.assertEqual(r["status"], "placed")
        self.assertEqual(self.fake.sent[0]["bracket_stop_loss_price"], "49500.0")

    def test_trades_rebuilt_from_fills(self):
        engine._log({"env": "demo", "event": "order", "status": "placed", "order_id": 11, "source": "auto:x"})
        cv = {"symbol": "BTCUSD", "contract_value": "0.001"}
        fills = [{"product": cv, "size": "4", "side": "buy", "price": "50000", "commission": "0.1", "created_at": "1", "order_id": 11},
                 {"product": cv, "size": "4", "side": "sell", "price": "50500", "commission": "0.1", "created_at": "2", "order_id": 12}]
        with mock.patch.object(engine, "_all_fills", lambda c: fills):
            r = engine.trades("demo")
        t = r["trades"][0]
        self.assertEqual((t["side"], t["contracts"], t["source"]), ("long", 4, "auto:x"))
        self.assertAlmostEqual(t["pnl"], 4 * 0.001 * 500 - 0.2)
        self.assertEqual(r["by_source"][0]["trades"], 1)

    def test_limits_bounds(self):
        with self.assertRaises(ValueError):
            engine.set_limits("demo", {"max_leverage": 500})


if __name__ == "__main__":
    unittest.main()
