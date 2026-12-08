"""Tiyaa's current CRT + TBS engine (ml/crt_signal.py), run walk-forward so it
can be compared with the other strategies under identical rules."""
from lab.strategies._engine import walk

NAME = "Current engine: CRT + TBS"
DESCRIPTION = "Tiyaa's live engine: higher-timeframe sweep and close back inside the range; engine's own stop/target."
MARKETS = "all (slow: runs the engine on every bar)"
PARAMS = {"max_bars": 8}


def signals(df, p):
    return walk("crt_signal", df)
