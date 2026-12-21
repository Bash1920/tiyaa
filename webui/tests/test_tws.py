"""TWS Scalping (UT Bot): the line, its signals, and the live scorer, on made-up data (no network).

Run:  cd webui && PYTHONPATH=. venv/bin/python -m unittest discover -s tests -v
"""
import unittest

import numpy as np
import pandas as pd

from lab import backtest, ta, utbot
from tws import tracker


def bars(closes, freq="5min", spread=1.0):
    idx = pd.date_range("2026-01-05 00:00", periods=len(closes), freq=freq, tz="UTC")
    c = np.asarray(closes, float)
    o = np.concatenate([[c[0]], c[:-1]])
    return pd.DataFrame({"open": o, "high": np.maximum(o, c) + spread, "low": np.minimum(o, c) - spread,
                         "close": c, "volume": 1.0}, index=idx)


def wave(n=400, seed=3):
    rng = np.random.default_rng(seed)
    return 100 + np.cumsum(rng.normal(0, 1, n)) + 8 * np.sin(np.arange(n) / 15)


class Line(unittest.TestCase):
    def test_matches_pine_rules_bar_by_bar(self):
        df = bars(wave())
        ts = utbot.line(df, 1.0, 10).to_numpy()
        c = df["close"].to_numpy()
        a = ta.atr(df, 10).to_numpy()
        for i in range(1, len(c)):
            p = ts[i - 1]
            if np.isnan(a[i]) or np.isnan(p):
                continue
            if c[i] > p and c[i - 1] > p:
                self.assertAlmostEqual(ts[i], max(p, c[i] - a[i]))       # ratchets up, never down
            elif c[i] < p and c[i - 1] < p:
                self.assertAlmostEqual(ts[i], min(p, c[i] + a[i]))       # ratchets down, never up
            elif c[i] > p:
                self.assertAlmostEqual(ts[i], c[i] - a[i])               # crossed up: jumps below price
            else:
                self.assertAlmostEqual(ts[i], c[i] + a[i])

    def test_signals_alternate_and_sit_on_the_right_side(self):
        df = bars(wave())
        st = utbot.state(df)
        flips = st[st["buy"] | st["sell"]]
        self.assertGreater(len(flips), 5)
        sides = flips["buy"].tolist()
        self.assertTrue(all(a != b for a, b in zip(sides, sides[1:])))   # buy, sell, buy...
        for t, r in flips.iterrows():
            if r["buy"]:
                self.assertGreater(df.loc[t, "close"], r["line"])
            else:
                self.assertLess(df.loc[t, "close"], r["line"])

    def test_bigger_key_means_fewer_signals(self):
        df = bars(wave(800))
        n1 = int((utbot.state(df, 1.0)[["buy", "sell"]].any(axis=1)).sum())
        n3 = int((utbot.state(df, 3.0)[["buy", "sell"]].any(axis=1)).sum())
        self.assertLess(n3, n1)


class LiveScorer(unittest.TestCase):
    def test_same_result_as_the_lab_for_every_signal(self):
        df = bars(wave(600), spread=0.6)
        st = utbot.state(df)
        fee = 0.001
        lab = {t["entry_time"]: t["r_net"] for t in backtest.simulate(df, utbot.lab_signals(df), 10_000, fee)}
        checked = 0
        for t in st.index[st["buy"] | st["sell"]]:
            rec = {"symbol": "BTCUSD", "side": "BUY" if st.loc[t, "buy"] else "SELL", "bar_time": int(t.timestamp() * 1000),
                   "stop": float(st.loc[t, "line"]), "fee": fee, "params": dict(utbot.DEFAULTS)}
            res = tracker.score(rec, df)
            entry_t = int(df.index[df.index.get_loc(t) + 1].timestamp() * 1000) if df.index.get_loc(t) + 1 < len(df) else None
            if res["status"] == "closed" and entry_t in lab:
                self.assertAlmostEqual(res["r"], lab[entry_t], places=9)
                checked += 1
        self.assertGreater(checked, 5)

    def test_stop_and_open_and_session_close(self):
        df = bars([100, 101, 102, 103, 104, 98, 97])
        rec = {"symbol": "BTCUSD", "side": "BUY", "bar_time": int(df.index[2].timestamp() * 1000), "stop": 99.0,
               "fee": 0.0, "params": dict(utbot.DEFAULTS)}
        r = tracker.score(rec, df)
        self.assertEqual((r["status"], r["how"], r["exit"]), ("closed", "stop", 99.0))   # the 98 bar touches 99
        self.assertAlmostEqual(r["r"], (99 - 102) / (102 - 99))
        r = tracker.score(dict(rec, bar_time=int(df.index[-1].timestamp() * 1000)), df)
        self.assertEqual(r["status"], "open")                                               # no bar after it yet
        # NSE: a trade still open at 15:30 is closed on the session's last bar.
        idx = pd.date_range("2026-01-05 15:00", periods=6, freq="5min", tz="Asia/Kolkata").tz_convert("UTC")
        nse = pd.DataFrame({"open": [100, 101, 102, 103, 104, 105.0], "high": [101, 102, 103, 104, 105, 106.0],
                            "low": [99.5, 100.5, 101.5, 102.5, 103.5, 104.5], "close": [101, 102, 103, 104, 105, 106.0],
                            "volume": 1.0}, index=idx)
        r = tracker.score({"symbol": "NIFTY", "side": "BUY", "bar_time": int(idx[0].timestamp() * 1000), "stop": 95.0,
                           "fee": 0.0, "params": dict(utbot.DEFAULTS)}, nse, now_ms=idx[-1].timestamp() * 1000 + 3_600_000)
        self.assertEqual((r["status"], r["how"], r["exit"]), ("closed", "session close", 106.0))

    def test_agree_split(self):
        self.assertEqual(tracker._agree("BUY", "bullish"), "agree")
        self.assertEqual(tracker._agree("SELL", "bullish"), "disagree")
        self.assertEqual(tracker._agree("SELL", "mixed"), "mixed")
        self.assertEqual(tracker._agree("BUY", None), "unknown")


if __name__ == "__main__":
    unittest.main()
