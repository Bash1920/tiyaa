"""Bearish: sell the first 1h close below the previous day's low, in the busy hours."""
from lab.strategies import _pdlevels

NAME = "Bearish: previous-day low break"
DESCRIPTION = ("Short only. On 1h bars, the first close below the previous UTC day's low between 17:30 and "
               "00:30 IST on a weekday (optionally only when the daily trend is down). Stop a multiple of the "
               "1h ATR, target a multiple of that risk, flat by 05:30 IST.")
MARKETS = "crypto, gold (1h)"
TIMEFRAME = "1h"
MIN_BARS = 1300          # the daily trend filter needs ~55 days of 1h bars
PARAMS = {"atr_mult": 1.0, "rr": 1.5, "filter": "trend", "max_bars": 24}


def signals(df, p):
    return _pdlevels.signals(df, p, -1)
