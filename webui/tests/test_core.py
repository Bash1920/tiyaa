"""Core rules of Tiyaa, checked on made-up data (no network).

Run:  cd webui && PYTHONPATH=. venv/bin/python -m unittest discover -s tests -v
"""
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

from lab import backtest, data as labdata
from sentiment import chains, confirm, plan, service, trend

IST = service.IST


def bars(closes, start="2026-01-05 09:15", freq="15min", tz="Asia/Kolkata", spread=1.0):
    idx = pd.date_range(start, periods=len(closes), freq=freq, tz=tz).tz_convert("UTC")
    c = np.asarray(closes, float)
    o = np.concatenate([[c[0]], c[:-1]])
    return pd.DataFrame({"open": o, "high": np.maximum(o, c) + spread, "low": np.minimum(o, c) - spread,
                         "close": c, "volume": 1.0}, index=idx)


class Confirmation(unittest.TestCase):
    def test_needed_win_rate(self):
        # R:R 2 with no costs needs 1/3; costs raise it
        self.assertAlmostEqual(confirm.needed({"t1": 1, "rr": 2.0, "fee_r": 0}), 1 / 3)
        self.assertGreater(confirm.needed({"t1": 1, "rr": 2.0, "fee_r": 0.1}), 1 / 3)
        self.assertIsNone(confirm.needed({"t1": None, "rr": 0, "fee_r": 0}))

    def test_rr_bands(self):
        self.assertEqual(confirm.rr_band(0.2), (0, 0.5))
        self.assertEqual(confirm.rr_band(1.2), (1.0, 1.5))
        self.assertEqual(confirm.rr_band(9), (2.5, float("inf")))


class PlanScoring(unittest.TestCase):
    def setUp(self):
        self.at = int(datetime(2026, 1, 5, 10, 0, tzinfo=IST).timestamp() * 1000)
        self.rec = {"at": self.at, "side": "buy", "entry": 100, "stop": 99, "t1": 102, "fee_r": 0.1,
                    "indian": True, "mcx": False, "date": "2026-01-05"}
        self.later = self.at + 10 * 3600_000

    def b(self, k, high, low, close):
        return {"time": self.at + k * 900_000, "open": close, "high": high, "low": low, "close": close}

    def test_target_first(self):
        self.assertEqual(plan.score(self.rec, [self.b(0, 101, 99.5, 101), self.b(1, 102.5, 100, 102)], self.later),
                         ("target", 2 - 0.1))

    def test_bar_touching_both_counts_as_stop(self):
        self.assertEqual(plan.score(self.rec, [self.b(0, 103, 98, 100)], self.later), ("stop", -1.1))

    def test_close_at_session_end(self):
        out = plan.score(self.rec, [self.b(0, 101, 99.5, 100.5)], self.later)
        self.assertEqual(out[0], "close")
        self.assertAlmostEqual(out[1], 0.5 - 0.1)

    def test_open_while_session_runs(self):
        self.assertIsNone(plan.score(self.rec, [self.b(0, 101, 99.5, 100.5)], self.at + 3600_000))


class Backtester(unittest.TestCase):
    def test_entry_next_open_and_gap_through_stop(self):
        df = bars([100, 100, 100, 90, 90], freq="1h", spread=0.1)
        df.iloc[3, df.columns.get_loc("open")] = 91.0             # opens below the 99 stop
        df.iloc[3, df.columns.get_loc("high")] = 91.5
        sig = pd.DataFrame(index=df.index, data={"side": [1, 0, 0, 0, 0], "stop": [99, np.nan, np.nan, np.nan, np.nan],
                                                 "target": np.nan})
        t = backtest.simulate(df, sig, max_bars=10, fee=0)[0]
        self.assertEqual(t["entry"], df["open"].iloc[1])         # next bar's open, not the signal close
        self.assertEqual(t["exit"], df["open"].iloc[3])          # gapped through 99: out at the open
        self.assertLess(t["r_net"], -1)

    def test_fee_in_r(self):
        df = bars([100, 100, 103, 103], freq="1h", spread=0.1)
        sig = pd.DataFrame(index=df.index, data={"side": [1, 0, 0, 0], "stop": [99, np.nan, np.nan, np.nan],
                                                 "target": [102, np.nan, np.nan, np.nan]})
        t = backtest.simulate(df, sig, max_bars=10, fee=0.001)[0]
        self.assertAlmostEqual(t["r_gross"] - t["r_net"], 0.001 * 100 / 1, places=6)


class TrendMap(unittest.TestCase):
    def test_up_down_sideways(self):
        up = bars(np.linspace(100, 200, 120))
        dn = bars(np.linspace(200, 100, 120))
        flat = bars(np.r_[np.linspace(200, 100, 110), np.linspace(100, 115, 10)])  # bounce: above the 20, 20 below the 50
        self.assertEqual(trend._directions(up)[0].iloc[-1], "up")
        self.assertEqual(trend._directions(dn)[0].iloc[-1], "down")
        self.assertEqual(trend._directions(flat)[0].iloc[-1], "sideways")

    def test_forming_bar_is_dropped(self):
        df = bars(np.linspace(100, 110, 10))
        now = df.index[-1] + pd.Timedelta("5min")             # last 15m bar still forming
        self.assertEqual(len(trend._completed(df, "15m", "NIFTY", now)), 9)
        self.assertEqual(len(trend._completed(df, "15m", "NIFTY", now + pd.Timedelta("20min"))), 10)

    def test_held_counts_next_bar(self):
        df = bars(np.linspace(100, 200, 120))
        held = trend._held(df, trend._directions(df)[0])
        self.assertEqual(held["up"]["pct"], 100.0)


class MarketHours(unittest.TestCase):
    def test_weekend_is_not_a_trading_day(self):
        sat = datetime(2026, 12, 12, 11, 0, tzinfo=IST)
        self.assertFalse(service.traded_today("nse", sat))
        self.assertEqual(service.nse_session_state(sat), "closed")

    def test_holiday_read_from_data(self):
        day = datetime(2026, 12, 10, 12, 0, tzinfo=IST)
        prev = int(datetime(2026, 12, 9, 15, 15, tzinfo=IST).timestamp() * 1000)
        service._traded.clear()
        with mock.patch.object(service, "_get", return_value=(200, {"data": [{"time": prev}]})):
            self.assertFalse(service.traded_today("nse", day))
            self.assertEqual(service.nse_session_state(day), "holiday")
            self.assertFalse(chains._due(day))
        service._traded.clear()

    def test_chain_slots(self):
        with mock.patch.object(service, "traded_today", return_value=True):
            d = lambda h, m: chains._due(datetime(2026, 12, 9, h, m, tzinfo=IST))  # noqa: E731
            self.assertFalse(d(9, 14))
            self.assertTrue(d(9, 15))
            self.assertTrue(d(15, 30))
            self.assertFalse(d(15, 31))


class Health(unittest.TestCase):
    def test_chain_slots_expected(self):
        import health
        with mock.patch.object(service, "traded_today", return_value=True), \
                mock.patch.object(chains, "DIR", Path(tempfile.mkdtemp())):
            self.assertIsNone(health._chains_today(datetime(2026, 12, 9, 9, 20, tzinfo=IST)))   # too early
            exp, saved = health._chains_today(datetime(2026, 12, 9, 10, 0, tzinfo=IST))
            self.assertEqual(exp, 3)
            self.assertEqual(saved, {"NIFTY": 0, "BANKNIFTY": 0})
            self.assertEqual(health._chains_today(datetime(2026, 12, 9, 18, 0, tzinfo=IST))[0], 25)
        self.assertIsNone(health._chains_today(datetime(2026, 12, 12, 11, 0, tzinfo=IST)))      # Saturday


class Costs(unittest.TestCase):
    def test_markets(self):
        for sym, m in [("BTCUSD", "crypto"), ("XAUUSD", "gold"), ("EURUSD", "forex"), ("NIFTY", "india"),
                       ("CRUDEOIL", "mcx"), ("MCX:GOLDM1!", "mcx")]:
            self.assertEqual(labdata.market(sym), m, sym)

    def test_save_and_refuse(self):
        keep_file, keep = labdata.COSTS_FILE, dict(labdata.DEFAULT_FEE)
        try:
            labdata.COSTS_FILE = Path(tempfile.mkdtemp()) / "costs.json"
            labdata.save_costs({"crypto": 0.08})
            self.assertAlmostEqual(labdata.DEFAULT_FEE["crypto"], 0.0008)
            self.assertAlmostEqual(json.loads(labdata.COSTS_FILE.read_text())["crypto"], 0.0008)
            with self.assertRaises(ValueError):
                labdata.save_costs({"crypto": 10})
            with self.assertRaises(ValueError):
                labdata.save_costs({"stocks": 0.1})
        finally:
            labdata.COSTS_FILE = keep_file
            labdata.DEFAULT_FEE.clear()
            labdata.DEFAULT_FEE.update(keep)

    def test_planner_uses_market_cost(self):
        self.assertEqual(plan._fee({"resolved": "PAXGUSDT"}), labdata.DEFAULT_FEE["gold"])
        self.assertEqual(plan._fee({"resolved": "", "mcx": True}), labdata.DEFAULT_FEE["mcx"])
        self.assertEqual(plan._fee({"resolved": "^NSEI", "indian": True}), labdata.DEFAULT_FEE["india"])


class Store(unittest.TestCase):
    def test_nse_hour_bars_start_at_915(self):
        from research import store
        df = bars(np.arange(25, dtype=float) + 100)            # 09:15 to 15:15 IST, one day
        with mock.patch.object(store, "load", return_value=df):
            h = store.nse_frame("NIFTY", "1h").tz_convert("Asia/Kolkata")
        self.assertEqual((h.index[0].hour, h.index[0].minute), (9, 15))
        self.assertEqual(h["open"].iloc[0], df["open"].iloc[0])
        self.assertEqual(h["close"].iloc[0], df["close"].iloc[3])


if __name__ == "__main__":
    unittest.main()
