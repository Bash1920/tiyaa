"""TWS Scalping (UT Bot), ported line for line from the trader's Pine script.

    atrDistance  = key * ATR(atr_period)                 (Wilder ATR, as Pine's ta.atr)
    trailingStop = ratchets toward price while price stays on one side, and
                   jumps to the other side of price when it is crossed
    Buy  = the close moves above the trailing stop (it was below on the bar before)
    Sell = the close moves below it

It is always on one side, has no target, and its only exit is the line or the
opposite signal. Completed bars only: callers pass bars that have closed.
"""
import numpy as np
import pandas as pd

from lab import ta

DEFAULTS = {"key": 1.0, "atr": 10}


def line(df: pd.DataFrame, key: float = 1.0, atr_period: int = 10) -> pd.Series:
    c = df["close"].to_numpy(float)
    a = (float(key) * ta.atr(df, int(atr_period))).to_numpy(float)
    ts = np.full(len(c), np.nan)
    for i in range(len(c)):
        if np.isnan(a[i]):
            continue
        prev = ts[i - 1] if i else np.nan
        if np.isnan(prev):
            ts[i] = c[i] - a[i]
        elif c[i] > prev and c[i - 1] > prev:
            ts[i] = max(prev, c[i] - a[i])
        elif c[i] < prev and c[i - 1] < prev:
            ts[i] = min(prev, c[i] + a[i])
        else:
            ts[i] = c[i] - a[i] if c[i] > prev else c[i] + a[i]
    return pd.Series(ts, index=df.index)


def state(df: pd.DataFrame, key: float = 1.0, atr_period: int = 10) -> pd.DataFrame:
    """Per bar: the line, which side price is on, and the Buy / Sell signals."""
    ts = line(df, key, atr_period)
    bull = (df["close"] > ts) & ts.notna()
    prev_ok = ts.shift(1).notna()
    was = bull.shift(1, fill_value=False)
    out = pd.DataFrame(index=df.index)
    out["line"] = ts
    out["bull"] = bull
    out["buy"] = prev_ok & bull & ~was
    out["sell"] = prev_ok & ~bull & was
    return out


def lab_signals(df: pd.DataFrame, key: float = 1.0, atr_period: int = 10) -> pd.DataFrame:
    """In the Strategy Lab's format: enter on each signal, stop at the line, out on the opposite signal."""
    st = state(df, key, atr_period)
    side = np.where(st["buy"], 1, np.where(st["sell"], -1, 0))
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = st["line"]
    out["target"] = np.nan
    out["exit"] = st["buy"] | st["sell"]
    return out
