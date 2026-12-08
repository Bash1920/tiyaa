"""Donchian channel breakout: the classic trend-following rule (Turtle-style).
Buy a close above the highest high of the last N bars, sell a close below the
lowest low; no fixed target, an ATR trailing stop lets winners run."""
import numpy as np
import pandas as pd

from lab import ta

NAME = "Donchian breakout (trend)"
DESCRIPTION = "Close breaks the N-bar high/low; ATR stop, ATR trailing stop, no fixed target."
MARKETS = "crypto, forex, commodities, indices"
PARAMS = {"lookback": 20, "atr_mult": 2.0, "trail_mult": 3.0, "max_bars": 100}


def signals(df, p):
    hi, lo = ta.donchian(df, p["lookback"])
    atr = ta.atr(df)
    side = np.where(df["close"] > hi, 1, np.where(df["close"] < lo, -1, 0))
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = df["close"] - side * p["atr_mult"] * atr
    out["target"] = np.nan
    out["trail"] = p["trail_mult"] * atr
    return out
