"""Price alerts: when a rule fires, re-arms and catches spikes between reads. No network."""
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from pricealerts import watcher as w


def rule(direction="rises", level=100.0, repeat=False):
    return {"id": "r1", "symbol": "BTCUSD", "direction": direction, "level": level, "repeat": repeat, "note": "",
            "active": True, "armed": True, "fired": 0, "last_fired": None}


class Rules(unittest.TestCase):
    def test_rises_fires_on_a_spike_and_stops_when_once(self):
        r = rule()
        self.assertIsNone(w._evaluate(r, 99.9, 99.0, 99.5, False))
        hit = w._evaluate(r, 100.2, 99.5, 99.8, False)       # a trade touched 100.2, last is back at 99.8
        self.assertEqual(hit[2], 100.2)
        self.assertFalse(r["active"])

    def test_falls(self):
        r = rule("falls", 50.0)
        self.assertIsNone(w._evaluate(r, 51, 50.01, 50.5, False))
        self.assertIsNotNone(w._evaluate(r, 51, 49.9, 50.2, False))

    def test_every_time_rearms_only_after_moving_back(self):
        r = rule(repeat=True)
        self.assertIsNotNone(w._evaluate(r, 100.5, 99.9, 100.4, False))
        self.assertTrue(r["active"])
        self.assertFalse(r["armed"])
        self.assertIsNone(w._evaluate(r, 100.5, 99.95, 99.95, False))   # only 0.05% back: not re-armed
        r["last_fired"] = int(time.time() * 1000) - 120_000
        w._evaluate(r, 99.9, 99.85, 99.85, False)                       # 0.15% back, a minute later
        self.assertTrue(r["armed"])
        self.assertIsNotNone(w._evaluate(r, 100.1, 99.9, 100.0, False))

    def test_binance_twin(self):
        self.assertEqual(w.binance_twin("BTCUSD"), "BTCUSDT")
        self.assertEqual(w.binance_twin("ETHUSD"), "ETHUSDT")
        self.assertIsNone(w.binance_twin("AAPLBUSD"))


class Polling(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.p = [mock.patch.object(w, "RULES", self.tmp / "rules.json"), mock.patch.object(w, "FIRED", self.tmp / "f.jsonl"),
                  mock.patch.object(w, "_rules", None), mock.patch.dict(w._feed, clear=True),
                  mock.patch.object(w, "notify", lambda *a: True),
                  mock.patch.object(w, "binance_check", lambda *a: {"source": "BTCUSDT", "reached": True, "best": 1}),
                  mock.patch.object(w, "_context", lambda a: None)]
        for x in self.p:
            x.start()

    def tearDown(self):
        for x in self.p:
            x.stop()

    def test_first_read_only_sets_start_and_a_gap_uses_candles(self):
        r = rule(level=105.0)
        w._load().append(r)
        with mock.patch.object(w, "_trades", lambda s: [(1_000, 100.0), (2_000, 101.0)]):
            w._poll("BTCUSD", [r])
        self.assertEqual(r["fired"], 0)
        # next read: every trade is newer than the last seen one -> trades were missed; the candle shows 106
        with mock.patch.object(w, "_trades", lambda s: [(9_000, 102.0), (9_500, 101.5)]), \
             mock.patch.object(w, "_candle_range", lambda s, since: (106.0, 100.5)):
            w._poll("BTCUSD", [r])
        self.assertEqual(r["fired"], 1)
        a = w.fired()[0]
        self.assertTrue(a["gap_filled"])
        self.assertEqual(a["extreme"], 106.0)

    def test_daily_levels_reset_each_day_and_wait_if_already_past(self):
        with mock.patch.object(w, "products", lambda: [{"symbol": "BTCUSD"}]), \
             mock.patch.object(w, "daily_levels", lambda s: (110.0, 90.0, "2026-12-20")), \
             mock.patch.object(w, "delta_price", lambda s: 85.0):
            made = w.add_daily("btcusd")
            self.assertEqual(len(made), 2)
            self.assertEqual(w.add_daily("BTCUSD"), [])                  # no duplicates
        hi = next(r for r in w._rules if r["auto"] == "pd_high")
        lo = next(r for r in w._rules if r["auto"] == "pd_low")
        self.assertEqual((hi["level"], hi["direction"], hi["armed"]), (110.0, "rises", True))
        self.assertEqual((lo["level"], lo["direction"], lo["armed"]), (90.0, "falls", False))   # 85 is already below
        self.assertTrue(lo["beyond_at_reset"])
        # next UTC day: new levels from the day just completed
        for r in w._rules:
            r["level_day"] = "2000-01-01"
        with mock.patch.object(w, "daily_levels", lambda s: (120.0, 100.0, "2026-12-21")), \
             mock.patch.object(w, "delta_price", lambda s: 105.0):
            w._refresh_auto()
        self.assertEqual((hi["level"], lo["level"], hi["armed"], lo["armed"]), (120.0, 100.0, True, True))
        self.assertEqual(hi["level_from"], "2026-12-21")

    def test_no_gap_no_candles(self):
        r = rule(level=105.0)
        w._load().append(r)
        with mock.patch.object(w, "_trades", lambda s: [(1_000, 100.0), (2_000, 101.0)]):
            w._poll("BTCUSD", [r])
        called = []
        with mock.patch.object(w, "_trades", lambda s: [(2_000, 101.0), (3_000, 104.0)]), \
             mock.patch.object(w, "_candle_range", lambda *a: called.append(1)):
            w._poll("BTCUSD", [r])
        self.assertEqual((r["fired"], called), (0, []))


if __name__ == "__main__":
    unittest.main()
