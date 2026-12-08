"""EMA crossover trend: fast EMA crosses the slow EMA. Exit on the opposite
cross or an ATR trailing stop, whichever comes first."""
import numpy as np
import pandas as pd

from lab import ta

NAME = "EMA crossover (trend)"
DESCRIPTION = "Fast EMA crosses slow EMA; exit on the reverse cross or an ATR trailing stop."
MARKETS = "crypto, forex"
PARAMS = {"fast": 20, "slow": 50, "atr_mult": 2.0, "trail_mult": 3.0, "max_bars": 150}


def signals(df, p):
    fast, slow = ta.ema(df["close"], p["fast"]), ta.ema(df["close"], p["slow"])
    atr = ta.atr(df)
    up, dn = ta.crossed_above(fast, slow), ta.crossed_below(fast, slow)
    side = np.where(up, 1, np.where(dn, -1, 0))
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = df["close"] - side * p["atr_mult"] * atr
    out["target"] = np.nan
    # Any cross ends the open trade (a long exits on a down-cross and vice versa;
    # the backtester only acts on it while a trade is open).
    out["exit"] = up | dn
    out["trail"] = p["trail_mult"] * atr
    return out
