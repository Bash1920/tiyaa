"""Shared rules for the bullish and bearish previous-day level strategies (hidden helper).

On 1-hour bars (UTC):
  - levels: the previous UTC day's high and low (00:00 UTC = 05:30 IST), the same
    levels the daily price alerts watch on Delta
  - trend filter: the daily trend from the trend map, on the last COMPLETED day:
    up = close > SMA20 > SMA50 and SMA20 above its value five days earlier
  - hours: entries only on bars that open 12:00-19:00 UTC (17:30-00:30 IST), on
    weekdays. Measured 22 Dec 2026, before these rules were tested: 12-20 UTC
    carries 42% of daily volume on BTC, ETH, SOL, XRP and PAX Gold; weekends 40% less.
  - one trade a day: the first bar that closes beyond the level in those hours
  - stop: atr_mult x ATR(14, 1h) from the entry close; target: rr x that risk
  - flat by the end of the UTC day: the 23:00 UTC bar's close exits at the next open
Uses only completed bars and yesterday's completed day: nothing from the future.
"""
import numpy as np
import pandas as pd

from lab import ta

HOURS = (12, 19)          # first and last bar-open hour (UTC) allowed to signal


def _daily(df):
    d = df.resample("1D").agg({"high": "max", "low": "min", "close": "last"}).dropna()
    s20, s50 = d["close"].rolling(20).mean(), d["close"].rolling(50).mean()
    up = (d["close"] > s20) & (s20 > s50) & (s20 > s20.shift(5))
    dn = (d["close"] < s20) & (s20 < s50) & (s20 < s20.shift(5))
    out = pd.DataFrame({"pdh": d["high"], "pdl": d["low"], "up": up, "down": dn}).shift(1)   # yesterday, completed
    return out


def signals(df: pd.DataFrame, p: dict, side: int) -> pd.DataFrame:
    day = df.index.normalize()
    dly = _daily(df).reindex(day)
    dly.index = df.index
    atr = ta.atr(df)
    hour, wd = df.index.hour, df.index.dayofweek
    in_hours = (hour >= HOURS[0]) & (hour <= HOURS[1]) & (wd < 5)
    if side > 0:
        beyond = df["close"] > dly["pdh"]
        trend_ok = dly["up"].fillna(False).astype(bool) if p["filter"] == "trend" else True
    else:
        beyond = df["close"] < dly["pdl"]
        trend_ok = dly["down"].fillna(False).astype(bool) if p["filter"] == "trend" else True
    cand = (beyond & in_hours & trend_ok & atr.notna()).to_numpy()
    first = np.zeros(len(df), bool)
    seen = set()
    for i in np.flatnonzero(cand):                       # first qualifying bar of each day
        if day[i] not in seen:
            seen.add(day[i])
            first[i] = True
    risk = p["atr_mult"] * atr
    out = pd.DataFrame(index=df.index)
    out["side"] = np.where(first, side, 0)
    out["stop"] = df["close"] - side * risk
    out["target"] = df["close"] + side * risk * p["rr"]
    out["exit"] = hour == 23
    return out
