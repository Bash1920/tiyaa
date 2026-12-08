"""Strategy Lab: backtest strategies on any instrument, honestly.

Conventions match ml/measure.py (the harness behind Tiyaa's measured numbers),
so a Lab result compares directly with the engines' published figures:
entry at the NEXT bar's open, a bar touching both stop and target is a loss,
and a 0.10% round-trip fee converted to R as fee x entry / risk.
"""
import os

TIYAA_URL = os.environ.get("TIYAA_URL", "http://localhost:3000").rstrip("/")
