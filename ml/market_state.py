"""Market state (regime) detection — pure pandas/numpy, no new dependencies.

Classifies the current market into one of three states so the signal engine can
weight its votes appropriately:

  trending  — a directional move is underway. Trend-following evidence (MA
              alignment, MACD, breakouts) is reliable; mean-reversion is not.
  ranging   — price is oscillating in a band. Mean-reversion evidence (RSI
              extremes, Bollinger touches, support/resistance) is reliable;
              breakout/trend evidence tends to whipsaw.
  volatile  — wide, erratic bars without clean direction (news, chop). Both
              styles degrade here, so signals are damped.

Nothing in this module alters existing indicators; it only reads them.
"""
import numpy as np
import pandas as pd


def _adx(df: pd.DataFrame, period: int = 14) -> pd.Series:
    """Wilder's ADX — trend STRENGTH (not direction). High = trending."""
    high, low, close = df["high"], df["low"], df["close"]
    up = high.diff()
    down = -low.diff()
    plus_dm = np.where((up > down) & (up > 0), up, 0.0)
    minus_dm = np.where((down > up) & (down > 0), down, 0.0)

    prev_close = close.shift(1)
    tr = pd.concat(
        [high - low, (high - prev_close).abs(), (low - prev_close).abs()], axis=1
    ).max(axis=1)

    alpha = 1 / period
    atr = tr.ewm(alpha=alpha, adjust=False, min_periods=period).mean()
    plus_di = 100 * pd.Series(plus_dm, index=df.index).ewm(alpha=alpha, adjust=False, min_periods=period).mean() / atr
    minus_di = 100 * pd.Series(minus_dm, index=df.index).ewm(alpha=alpha, adjust=False, min_periods=period).mean() / atr
    dx = 100 * (plus_di - minus_di).abs() / (plus_di + minus_di).replace(0, np.nan)
    return dx.ewm(alpha=alpha, adjust=False, min_periods=period).mean()


def detect_state(df: pd.DataFrame) -> dict:
    """Return {state, adx, bb_width_pct, atr_ratio, confidence, reason}."""
    if len(df) < 30:
        return {"state": "unknown", "reason": "insufficient data", "adx": None,
                "bb_width_pct": None, "atr_ratio": None, "confidence": 0}

    adx_series = _adx(df)
    adx = float(adx_series.iloc[-1]) if not pd.isna(adx_series.iloc[-1]) else None

    last = df.iloc[-1]
    close = float(last["close"])

    # Bollinger width as % of price — a squeeze means range, expansion means move.
    bb_width_pct = None
    if not pd.isna(last.get("bb_upper", np.nan)) and not pd.isna(last.get("bb_lower", np.nan)):
        bb_width_pct = float((last["bb_upper"] - last["bb_lower"]) / close * 100)

    # Current ATR vs its own recent average — >1 means unusually wide bars.
    atr_ratio = None
    if "atr" in df.columns and not pd.isna(last["atr"]):
        atr_avg = float(df["atr"].tail(50).mean())
        if atr_avg > 0:
            atr_ratio = float(last["atr"]) / atr_avg

    # --- classification -------------------------------------------------
    # Volatile takes precedence: erratic bars make both styles unreliable.
    state, reason, conf = "ranging", "", 50

    if atr_ratio is not None and atr_ratio >= 1.6 and (adx is None or adx < 25):
        state = "volatile"
        reason = f"bars {atr_ratio:.1f}x wider than usual without clear direction"
        conf = min(90, 50 + int((atr_ratio - 1.6) * 50))
    elif adx is not None and adx >= 25:
        state = "trending"
        reason = f"ADX {adx:.0f} — directional move underway"
        conf = min(95, 50 + int((adx - 25) * 2))
    elif adx is not None and adx < 20:
        state = "ranging"
        reason = f"ADX {adx:.0f} — no directional strength, price oscillating"
        conf = min(90, 50 + int((20 - adx) * 3))
    else:
        # ADX 20-25 is the grey zone between range and trend.
        state = "ranging"
        reason = f"ADX {adx:.0f} — weak/emerging trend, treated as range" if adx else "indeterminate"
        conf = 45

    return {
        "state": state,
        "adx": round(adx, 1) if adx is not None else None,
        "bb_width_pct": round(bb_width_pct, 2) if bb_width_pct is not None else None,
        "atr_ratio": round(atr_ratio, 2) if atr_ratio is not None else None,
        "confidence": conf,
        "reason": reason,
    }


# Vote weighting by market state.
#
# MEASURED RESULT (2026-07-26): applying regime-based weights made results WORSE
# on every instrument tested over ~40 days of 1h data:
#     BTC  -0.024 R -> -0.140 R
#     ETH  +0.175 R -> -0.001 R
#     GOLD +0.119 R -> +0.077 R
# The theory (trend-following in trends, mean-reversion in ranges) is sound in
# principle, but this implementation degraded live performance, so the weights
# are held at 1.0 — i.e. state is DETECTED and REPORTED, but does not alter the
# signal. Re-enable only if a backtest shows an improvement.
#
# To experiment, edit these values and re-run:  node backend/backtest.js SYM 1h
VOTE_WEIGHTS = {
    "trending": {"trend": 1.0, "reversion": 1.0, "pattern": 1.0, "level": 1.0},
    "ranging":  {"trend": 1.0, "reversion": 1.0, "pattern": 1.0, "level": 1.0},
    "volatile": {"trend": 1.0, "reversion": 1.0, "pattern": 1.0, "level": 1.0},
    "unknown":  {"trend": 1.0, "reversion": 1.0, "pattern": 1.0, "level": 1.0},
}


def weight_for(state: str, family: str) -> float:
    return VOTE_WEIGHTS.get(state, VOTE_WEIGHTS["unknown"]).get(family, 1.0)
