"""RSI(2) mean reversion (Connors-style): in an uptrend (close above the
200-bar SMA) buy a sharp short-term dip (RSI-2 below 10) and sell the bounce
when price closes back above the 5-bar SMA. Mirror image for shorts."""
import numpy as np
import pandas as pd

from lab import ta

NAME = "RSI-2 pullback (mean reversion)"
DESCRIPTION = "With the 200-SMA trend, buy RSI(2) < 10 dips / sell RSI(2) > 90 pops; exit back across the 5-SMA."
MARKETS = "crypto, forex, indices"
PARAMS = {"trend": 200, "rsi_low": 10, "rsi_high": 90, "exit_sma": 5, "atr_mult": 2.5, "max_bars": 10, "shorts": 1}


def signals(df, p):
    c = df["close"]
    r2 = ta.rsi(c, 2)
    trend = ta.sma(c, p["trend"])
    ex = ta.sma(c, p["exit_sma"])
    atr = ta.atr(df)
    long_ = (c > trend) & (r2 < p["rsi_low"])
    short = (c < trend) & (r2 > p["rsi_high"]) & bool(p["shorts"])
    side = np.where(long_, 1, np.where(short, -1, 0))
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = c - side * p["atr_mult"] * atr
    out["target"] = np.nan
    # Close back across the short SMA ends the trade in either direction: for a
    # long that is c > ex, for a short c < ex. A trade is only one side at a
    # time, so flag both and let the open trade's side decide.
    out["exit"] = ((c > ex) & (c.shift(1) <= ex.shift(1))) | ((c < ex) & (c.shift(1) >= ex.shift(1)))
    return out
