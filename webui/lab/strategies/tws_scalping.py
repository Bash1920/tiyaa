"""TWS Scalping (UT Bot): the trader's own TradingView indicator, tested as a trade."""
import pandas as pd

from lab import utbot

NAME = "TWS Scalping (UT Bot)"
DESCRIPTION = ("The trader's TradingView indicator: an ATR trailing stop that flips sides. Buy when the "
               "close crosses above it, sell when below; stop at the line, out on the opposite signal, "
               "no fixed target. A larger key value puts the stop further away, so costs take less of each trade.")
MARKETS = "any: NSE/BSE indices and stocks, MCX, crypto, forex, gold"
PARAMS = {"key": 1.0, "atr": 10, "max_bars": 200}


def signals(df: pd.DataFrame, p: dict) -> pd.DataFrame:
    return utbot.lab_signals(df, p["key"], p["atr"])
