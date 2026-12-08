"""Shared walk-forward wrapper for Tiyaa's existing engines (ml/*.py).

Each bar the engine sees only the bars up to that one (a trailing window, as
production feeds it ~200-300 candles), exactly like ml/measure.py."""
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ML = Path(__file__).resolve().parents[3] / "ml"
if str(ML) not in sys.path:
    sys.path.insert(0, str(ML))

TF_NAME = {"5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d"}


def infer_tf(df):
    secs = (df.index[1:] - df.index[:-1]).total_seconds()
    step = float(np.median(secs)) if len(secs) else 3600
    return min({300: "5m", 900: "15m", 3600: "1h", 14400: "4h", 86400: "1d"}.items(),
               key=lambda kv: abs(kv[0] - step))[1]


def walk(module_name, df, window=300, warmup=120):
    mod = __import__(module_name)
    tf = infer_tf(df)
    n = len(df)
    side = np.zeros(n)
    stop = np.full(n, np.nan)
    target = np.full(n, np.nan)
    for i in range(warmup, n):
        w = df.iloc[max(0, i - window + 1): i + 1]
        try:
            r = mod.analyse(w, "LAB", tf)
        except Exception:
            continue
        s = r.get("signal")
        if s not in ("BUY", "SELL") or r.get("stop_loss") is None or r.get("target_price") is None:
            continue
        side[i] = 1 if s == "BUY" else -1
        stop[i] = float(r["stop_loss"])
        target[i] = float(r["target_price"])
    out = pd.DataFrame(index=df.index)
    out["side"], out["stop"], out["target"] = side, stop, target
    return out
