"""Bollinger Band reversion: after a close outside a band, enter when price
closes back inside it and target the middle band."""
import numpy as np
import pandas as pd

from lab import ta

NAME = "Bollinger re-entry (mean reversion)"
DESCRIPTION = "Close back inside the 20/2 band after closing outside it; target the middle band, ATR stop."
MARKETS = "forex, crypto"
PARAMS = {"length": 20, "k": 2.0, "atr_mult": 1.5, "max_bars": 30}


def signals(df, p):
    c = df["close"]
    lo, mid, hi = ta.bollinger(c, p["length"], p["k"])
    atr = ta.atr(df)
    # Re-entry that still has room to the middle band (target on the right side).
    long_ = (c.shift(1) < lo.shift(1)) & (c > lo) & (c < mid)
    short = (c.shift(1) > hi.shift(1)) & (c < hi) & (c > mid)
    side = np.where(long_, 1, np.where(short, -1, 0))
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = c - side * p["atr_mult"] * atr
    out["target"] = np.where(side != 0, mid, np.nan)
    return out
