"""Tiyaa's current SMC engine (ml/smc_signal.py), run walk-forward so it can be
compared with the other strategies under identical rules."""
from lab.strategies._engine import walk

NAME = "Current engine: SMC + candle confirmation"
DESCRIPTION = ("Tiyaa's live engine: higher-timeframe structure bias, liquidity sweep, structure shift with "
               "displacement, return to the order block / fair value gap, engulfing or hammer confirmation.")
MARKETS = "all (runs the engine on every bar; trades rarely, so test long history)"
PARAMS = {"max_bars": 30}


def signals(df, p):
    return walk("smc_signal", df)
