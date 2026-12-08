"""TEMPLATE: copy this file to a new name in this folder (e.g. my_vwap_bounce.py),
edit it, then press Reload in the Strategy Lab. Files starting with "_" are hidden.

How a strategy works
    signals(df, p) gets completed OHLCV bars (df: open, high, low, close, volume,
    UTC time index) and your parameters p, and returns a DataFrame on the same
    index with, for each bar, what you would do at that bar's CLOSE:

        side    1 = buy, -1 = sell, 0 = nothing
        stop    stop-loss price (required whenever side is not 0)
        target  take-profit price, or NaN for no fixed target
        exit    optional: True when your rule says "get out" (exits at next open)
        trail   optional: trailing-stop distance in price, moved after each close

    The Lab enters at the NEXT bar's open, holds one trade at a time, and closes
    after p["max_bars"] bars if nothing else triggered. Use only data up to each
    bar (no .shift(-1), no future values), or the test lies.
"""
import numpy as np
import pandas as pd

from lab import ta

NAME = "My strategy"
DESCRIPTION = "One or two sentences on the idea, so you remember why you tested it."
MARKETS = "crypto, forex"
PARAMS = {"fast": 9, "slow": 21, "atr_mult": 1.5, "rr": 2.0, "max_bars": 30}


def signals(df: pd.DataFrame, p: dict) -> pd.DataFrame:
    fast, slow = ta.ema(df["close"], p["fast"]), ta.ema(df["close"], p["slow"])
    atr = ta.atr(df)
    long_ = ta.crossed_above(fast, slow)
    short = ta.crossed_below(fast, slow)
    side = np.where(long_, 1, np.where(short, -1, 0))
    risk = p["atr_mult"] * atr
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = df["close"] - side * risk
    out["target"] = df["close"] + side * risk * p["rr"]
    return out
