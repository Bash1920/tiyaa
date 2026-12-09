"""NSE opening-range breakout. The session's first minutes (from 09:15 IST) set a
range; trade the first close outside it before the entry cut-off, stop inside the
range (at its far side or its middle), optional target as a multiple of the risk,
out by 15:15 IST. One trade a day.

Why this one: replaying the panel's readings on 60 days, NIFTY holding above
(below) its 09:15-09:30 range was followed by a rise (fall) over the next hour
63.5% of 192 times, the only reading clearly better than a coin flip."""
import numpy as np
import pandas as pd

NAME = "NSE opening-range breakout"
DESCRIPTION = "First close outside the 09:15 IST opening range; stop at the range's far side or middle; out by 15:15 IST."
MARKETS = "NSE indices and stocks (15m or 1h)"
PARAMS = {"range_min": 15, "entry_until": 14.0, "stop_at": 1.0, "rr": 0.0, "flat_at": 15.25, "max_bars": 30}
# stop_at: 1.0 = the far side of the range, 0.5 = its middle.  rr: 0 = no target, hold to flat_at.


def signals(df, p):
    ist = df.index.tz_convert("Asia/Kolkata")
    hour = pd.Index(ist.hour + ist.minute / 60)
    day = pd.Series(ist.normalize(), index=df.index)
    start = 9.25
    in_range = (hour >= start) & (hour < start + p["range_min"] / 60)
    rng = df[in_range].groupby(day[in_range]).agg(hi=("high", "max"), lo=("low", "min"))
    hi = day.map(rng["hi"])
    lo = day.map(rng["lo"])
    # a bar's close is known at its end: the first decision is at the bar that ends after the range
    bar_end = hour + (df.index[1:] - df.index[:-1]).min().total_seconds() / 3600 if len(df) > 1 else hour
    window = (np.asarray(hour) >= start + p["range_min"] / 60) & (np.asarray(bar_end) <= p["entry_until"] + 1e-9)
    c = df["close"]
    up = window & (c > hi)
    dn = window & (c < lo)
    first = (up | dn) & ~(up | dn).groupby(day).cumsum().gt(1)
    side = np.where(first & up, 1, np.where(first & dn, -1, 0))
    mid = (hi + lo) / 2
    far = np.where(side > 0, lo, hi)
    stop = np.where(side != 0, np.where(p["stop_at"] >= 1.0, far, mid), np.nan)
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = stop
    risk = (c - out["stop"]).abs()
    out["target"] = c + side * risk * p["rr"] if p["rr"] > 0 else np.nan
    # flag the bar that ENDS at flat_at, so the exit is the next bar's open, the same day
    out["exit"] = pd.Series(np.asarray(bar_end) >= p["flat_at"] - 1e-9, index=df.index)
    return out
