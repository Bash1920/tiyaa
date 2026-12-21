"""Strategy Builder: rules, Pine conversion, saving, six-market verdicts."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

from builder import files, markets, pine, rules


def frame(n=3000, seed=3):
    rng = np.random.default_rng(seed)
    idx = pd.date_range("2026-01-01", periods=n, freq="1h", tz="UTC")
    c = 100 * np.exp(np.cumsum(rng.normal(0, 0.01, n)))
    o = np.r_[c[0], c[:-1]]
    return pd.DataFrame({"open": o, "high": np.maximum(o, c) * 1.003, "low": np.minimum(o, c) * 0.997,
                         "close": c, "volume": rng.uniform(1, 5, n)}, index=idx)


SPEC = {"name": "Test EMA", "timeframe": "1h",
        "long": {"on": True, "all": [{"left": {"k": "close"}, "op": "crosses_above", "right": {"k": "ema", "n": 20}},
                                     {"trend": "up"}]},
        "short": {"on": True, "all": [{"left": {"k": "rsi", "n": 14}, "op": "above", "right": {"k": "num", "v": 70}}]},
        "hours": {"from": "17:30", "to": "00:30"}, "weekdays_only": True, "one_per_day": True,
        "stop": {"type": "atr", "value": 1.5}, "target": {"type": "r", "value": 2}, "max_bars": 24, "flat_daily": True}


class RulesTest(unittest.TestCase):
    def test_validate_and_describe(self):
        s = rules.validate(SPEC)
        d = rules.describe(s)
        self.assertIn("Buy when Close crosses above EMA(20) and daily trend up", d)
        self.assertIn("17:30-00:30 IST", d)
        for bad in ({**SPEC, "stop": {}}, {**SPEC, "timeframe": "3m"}, {**SPEC, "name": ""},
                    {**SPEC, "long": {"on": True, "all": []}},
                    {**SPEC, "long": {"on": True, "all": [{"left": {"k": "ema", "n": 0}, "op": "above", "right": {"k": "close"}}]}}):
            with self.assertRaises(ValueError):
                rules.validate(bad)

    def test_signals_rules_hours_and_no_lookahead(self):
        s = rules.validate(SPEC)
        df = frame()
        sig = rules.signals(df, {}, s)
        act = sig[sig.side != 0]
        self.assertGreater(len(act), 0)
        ist = act.index + pd.Timedelta(minutes=330)
        m = ist.hour * 60 + ist.minute
        self.assertTrue(((m >= 17 * 60 + 30) | (m <= 30)).all())
        self.assertTrue((act.index.dayofweek < 5).all())
        self.assertEqual(act.index.normalize().value_counts().max(), 1)
        self.assertTrue((((df.close - sig.stop) * sig.side)[sig.side != 0] > 0).all())
        cut = rules.signals(df.iloc[:-400], {}, s)
        a = sig.loc[cut.index, ["side", "stop"]].fillna(0)
        b = cut[["side", "stop"]].fillna(0)
        self.assertTrue(np.allclose(a.to_numpy(float), b.to_numpy(float)))


PINE = '''//@version=5
strategy("EMA x", overlay=true)
f = input.int(9, "fast")
s = input.int(21)
stopPct = input.float(1.0) / 100
a = ta.ema(close, f)
b = ta.ema(close, s)
plot(a)
if ta.crossover(a, b) and close > ta.sma(close, 50)
    strategy.entry("L", strategy.long)
if ta.crossunder(a, b)
    strategy.close("L")
strategy.exit("x", "L", stop=strategy.position_avg_price * (1 - stopPct), limit=strategy.position_avg_price * 1.03)
'''


class PineTest(unittest.TestCase):
    def test_converts_and_runs(self):
        r = pine.convert(PINE, timeframe="1h")
        self.assertEqual(r["params"]["f"], 9)
        self.assertEqual(r["params"]["stopPct"], 1.0)
        self.assertEqual(r["ignored"], [8])
        ns = {}
        exec(compile(r["source"], "conv", "exec"), ns)
        sig = ns["signals"](frame(), dict(ns["PARAMS"]))
        lon = sig[sig.side > 0]
        self.assertGreater(len(lon), 0)
        self.assertTrue((sig.side >= 0).all())
        self.assertTrue(np.allclose(lon.stop, frame().close[lon.index] * 0.99))
        self.assertTrue(sig.exit.any())

    def test_unsupported_is_named_with_its_line(self):
        for src, line in (("strategy('x')\nvar float h = na\n", "line 2"),
                          ("strategy('x')\nh = request.security(syminfo.tickerid, 'D', close)\n", "line 2"),
                          ("strategy('x')\nx = ta.ema(close, 9)\nx := x + 1\n", "line 3"),
                          ("strategy('x')\nif close > open\n    strategy.exit('a', loss=100)\n", "line 3")):
            with self.assertRaises(pine.PineError) as cm:
                pine.convert(src)
            self.assertIn(line, str(cm.exception))
        with self.assertRaises(pine.PineError):
            pine.convert("indicator('x')\nplot(close)\n")          # no entries

    def test_no_code_injection(self):
        with self.assertRaises(pine.PineError):
            pine.convert("strategy('x')\nz = __import__('os')\nif close > z\n    strategy.entry('L', strategy.long)\n")


class FilesAndMarketsTest(unittest.TestCase):
    def test_save_spec_round_trip(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(files, "STRAT_DIR", Path(d)):
            r = files.save_spec(SPEC)
            self.assertEqual(r["key"], "b_test_ema")
            self.assertEqual(files.load_spec("b_test_ema")["long"], rules.validate(SPEC)["long"])
            with self.assertRaises(ValueError):
                files.delete("ema_trend")          # shipped strategies cannot be deleted here

    def test_checker_catches_lookahead(self):
        bad = ("import pandas as pd\nPARAMS = {}\n"
               "def signals(df, p):\n    up = df.close.shift(-1) > df.close\n"
               "    return pd.DataFrame({'side': up.astype(int), 'stop': df.close * 0.99}, index=df.index)\n")
        r = files.check_source(bad)
        self.assertFalse(r["ok"])
        self.assertIn("looks ahead", " ".join(r["problems"]))

    def test_eligibility_needs_two_histories(self):
        res = {"key": "k", "overall": "passes", "passes_on": ["BTCUSDT", "ETHUSDT"],
               "markets": {"BTCUSD": {"history": "BTCUSDT", "verdict": "passes"},
                           "ETHUSD": {"history": "ETHUSDT", "verdict": "passes"},
                           "SOLUSD": {"history": "SOLUSDT", "verdict": "fails"}}}
        with mock.patch.object(markets, "get", lambda k: res):
            self.assertTrue(markets.eligible("k", "BTCUSD")[0])
            self.assertFalse(markets.eligible("k", "SOLUSD")[0])
        one = {**res, "overall": "passes_one_market", "passes_on": ["BTCUSDT"]}
        with mock.patch.object(markets, "get", lambda k: one):
            self.assertFalse(markets.eligible("k", "BTCUSD")[0])


if __name__ == "__main__":
    unittest.main()
