"""Tiyaa's rules engine (ml/rules_signal.py), run walk-forward under the same
rules as everything else in the Lab."""
from lab.strategies._engine import walk

NAME = "Current engine: Rules"
DESCRIPTION = "Tiyaa's rules engine: trend, levels, patterns and market state; engine's own stop/target."
MARKETS = "all (slow: runs the engine on every bar)"
PARAMS = {"max_bars": 8}


def signals(df, p):
    return walk("rules_signal", df)
