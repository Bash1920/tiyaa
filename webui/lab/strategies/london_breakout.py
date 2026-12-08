"""London opening-range breakout for forex. The first hour of London trading
(07:00-08:00 UTC) sets a range; trade the first close outside it before
noon UTC, stop at the other side of the range, target a multiple of the risk,
and close by 16:00 UTC. One trade a day. Use 15m or 1h bars."""
import numpy as np
import pandas as pd

NAME = "London opening-range breakout (forex)"
DESCRIPTION = "First close outside the 07:00-08:00 UTC range, before 12:00 UTC; stop at the far side; out by 16:00 UTC."
MARKETS = "forex (15m or 1h)"
PARAMS = {"range_start": 7, "range_end": 8, "entry_until": 12, "flat_at": 16, "rr": 1.5, "max_bars": 40}


def signals(df, p):
    idx = df.index
    hour = idx.hour + idx.minute / 60
    day = idx.normalize()
    in_range = (hour >= p["range_start"]) & (hour < p["range_end"])
    rng = df[in_range].groupby(day[in_range]).agg(hi=("high", "max"), lo=("low", "min"))
    hi = pd.Series(day, index=idx).map(rng["hi"])
    lo = pd.Series(day, index=idx).map(rng["lo"])
    window = (hour >= p["range_end"]) & (hour < p["entry_until"])
    c = df["close"]
    up = window & (c > hi)
    dn = window & (c < lo)
    # only the first breakout of each day
    first = (up | dn) & ~(up | dn).groupby(day).cumsum().gt(1)
    side = np.where(first & up, 1, np.where(first & dn, -1, 0))
    out = pd.DataFrame(index=idx)
    out["side"] = side
    out["stop"] = np.where(side > 0, lo, np.where(side < 0, hi, np.nan))
    risk = (c - out["stop"]).abs()
    out["target"] = c + side * risk * p["rr"]
    out["exit"] = pd.Series(hour >= p["flat_at"], index=idx)
    return out
