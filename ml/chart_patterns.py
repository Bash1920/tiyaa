"""Chart-structure patterns — reversal (B) and continuation (C).

These are multi-bar *price-structure* patterns, distinct from the single/triple
candlestick patterns already in patterns.py:

  Reversal    : Double Top, Double Bottom, Head & Shoulders, Inverse H&S
  Continuation: Bull Flag, Bear Flag, Ascending / Descending / Symmetrical
                Triangle

Everything is derived from swing pivots (local highs/lows), pure pandas/numpy.
Detection is deliberately conservative — a pattern is only reported when its
geometry is clean and it completed recently, because loose pattern matching
produces noise, and noise is what degrades a signal engine.
"""
import numpy as np
import pandas as pd

RECENT_BARS = 6      # pattern must have completed within this many bars
PIVOT_WINDOW = 3     # bars on each side that define a swing pivot


def _pivots(df: pd.DataFrame, window: int = PIVOT_WINDOW):
    """Return (highs, lows) as lists of (index, price), oldest first."""
    high = df["high"].to_numpy()
    low = df["low"].to_numpy()
    n = len(df)
    highs, lows = [], []
    for i in range(window, n - window):
        seg_h = high[i - window: i + window + 1]
        seg_l = low[i - window: i + window + 1]
        if high[i] == seg_h.max() and (not highs or i - highs[-1][0] >= window):
            highs.append((i, float(high[i])))
        if low[i] == seg_l.min() and (not lows or i - lows[-1][0] >= window):
            lows.append((i, float(low[i])))
    return highs, lows


def _close_enough(a: float, b: float, tol: float) -> bool:
    ref = max(abs(a), abs(b), 1e-12)
    return abs(a - b) / ref <= tol


def _p(name, direction, kind, idx, confidence, detail):
    return {
        "type": name,
        "direction": direction,          # bullish | bearish
        "kind": kind,                    # reversal | continuation
        "index": int(idx),
        "confidence": int(confidence),
        "detail": detail,
    }


# --------------------------------------------------------------------------
# B. Reversal patterns
# --------------------------------------------------------------------------
def _double_top_bottom(df, highs, lows, n):
    out = []
    # Double Top: two comparable peaks separated by a trough → bearish
    if len(highs) >= 2 and lows:
        (i1, p1), (i2, p2) = highs[-2], highs[-1]
        if n - i2 <= RECENT_BARS + PIVOT_WINDOW and i2 - i1 >= PIVOT_WINDOW * 2:
            troughs = [(i, p) for i, p in lows if i1 < i < i2]
            if troughs and _close_enough(p1, p2, 0.015):
                neck = min(t[1] for t in troughs)
                depth = (min(p1, p2) - neck) / max(min(p1, p2), 1e-12)
                if depth >= 0.01:  # a real trough, not a wiggle
                    conf = 65 + min(20, int(depth * 400))
                    out.append(_p("Double Top", "bearish", "reversal", i2, conf,
                                  f"peaks {p1:.4g}/{p2:.4g}, neckline {neck:.4g}"))
    # Double Bottom: two comparable troughs separated by a peak → bullish
    if len(lows) >= 2 and highs:
        (i1, p1), (i2, p2) = lows[-2], lows[-1]
        if n - i2 <= RECENT_BARS + PIVOT_WINDOW and i2 - i1 >= PIVOT_WINDOW * 2:
            peaks = [(i, p) for i, p in highs if i1 < i < i2]
            if peaks and _close_enough(p1, p2, 0.015):
                neck = max(pk[1] for pk in peaks)
                height = (neck - max(p1, p2)) / max(neck, 1e-12)
                if height >= 0.01:
                    conf = 65 + min(20, int(height * 400))
                    out.append(_p("Double Bottom", "bullish", "reversal", i2, conf,
                                  f"troughs {p1:.4g}/{p2:.4g}, neckline {neck:.4g}"))
    return out


def _head_shoulders(df, highs, lows, n):
    out = []
    # H&S: 3 peaks, middle highest, shoulders comparable → bearish
    if len(highs) >= 3:
        (i1, l), (i2, h), (i3, r) = highs[-3], highs[-2], highs[-1]
        if n - i3 <= RECENT_BARS + PIVOT_WINDOW and h > l and h > r and _close_enough(l, r, 0.03):
            prominence = (h - max(l, r)) / max(h, 1e-12)
            if prominence >= 0.01:
                conf = 70 + min(20, int(prominence * 400))
                out.append(_p("Head & Shoulders", "bearish", "reversal", i3, conf,
                              f"head {h:.4g}, shoulders {l:.4g}/{r:.4g}"))
    # Inverse H&S: 3 troughs, middle lowest → bullish
    if len(lows) >= 3:
        (i1, l), (i2, h), (i3, r) = lows[-3], lows[-2], lows[-1]
        if n - i3 <= RECENT_BARS + PIVOT_WINDOW and h < l and h < r and _close_enough(l, r, 0.03):
            prominence = (min(l, r) - h) / max(min(l, r), 1e-12)
            if prominence >= 0.01:
                conf = 70 + min(20, int(prominence * 400))
                out.append(_p("Inverse Head & Shoulders", "bullish", "reversal", i3, conf,
                              f"head {h:.4g}, shoulders {l:.4g}/{r:.4g}"))
    return out


# --------------------------------------------------------------------------
# C. Continuation patterns
# --------------------------------------------------------------------------
def _flag(df, n):
    """Sharp impulse followed by a tight counter-trend drift."""
    out = []
    close = df["close"].to_numpy()
    high = df["high"].to_numpy()
    low = df["low"].to_numpy()
    if n < 30:
        return out
    pole_len, flag_len = 8, 6
    p_start, p_end = n - (pole_len + flag_len), n - flag_len
    if p_start < 0:
        return out
    pole_move = (close[p_end - 1] - close[p_start]) / max(abs(close[p_start]), 1e-12)
    flag_hi, flag_lo = high[p_end:].max(), low[p_end:].min()
    flag_range = (flag_hi - flag_lo) / max(abs(close[p_end]), 1e-12)
    pole_range = abs(pole_move)
    # Flag must be a tight consolidation relative to the pole.
    if pole_range >= 0.02 and flag_range <= pole_range * 0.5:
        drift = (close[-1] - close[p_end]) / max(abs(close[p_end]), 1e-12)
        conf = 60 + min(20, int(pole_range * 300))
        if pole_move > 0 and drift <= 0:
            out.append(_p("Bull Flag", "bullish", "continuation", n - 1, conf,
                          f"pole +{pole_range*100:.1f}%, flag {flag_range*100:.1f}%"))
        elif pole_move < 0 and drift >= 0:
            out.append(_p("Bear Flag", "bearish", "continuation", n - 1, conf,
                          f"pole -{pole_range*100:.1f}%, flag {flag_range*100:.1f}%"))
    return out


def _triangle(df, highs, lows, n):
    """Converging / flat-edge triangles from the last two pivots per side."""
    out = []
    if len(highs) < 2 or len(lows) < 2:
        return out
    (hi1, hp1), (hi2, hp2) = highs[-2], highs[-1]
    (li1, lp1), (li2, lp2) = lows[-2], lows[-1]
    if n - max(hi2, li2) > RECENT_BARS + PIVOT_WINDOW * 2:
        return out
    flat_tol = 0.008
    highs_flat = _close_enough(hp1, hp2, flat_tol)
    lows_flat = _close_enough(lp1, lp2, flat_tol)
    highs_down = hp2 < hp1 and not highs_flat
    lows_up = lp2 > lp1 and not lows_flat

    if highs_flat and lows_up:
        out.append(_p("Ascending Triangle", "bullish", "continuation", n - 1, 65,
                      f"flat resistance {hp2:.4g}, rising support"))
    elif lows_flat and highs_down:
        out.append(_p("Descending Triangle", "bearish", "continuation", n - 1, 65,
                      f"flat support {lp2:.4g}, falling resistance"))
    elif highs_down and lows_up:
        # Symmetrical triangle — direction unknown until it breaks, so it is
        # reported as neutral context rather than a directional vote.
        out.append(_p("Symmetrical Triangle", "neutral", "continuation", n - 1, 55,
                      "converging highs and lows — awaiting breakout"))
    return out


def detect_chart_patterns(df: pd.DataFrame) -> list:
    """Return every reversal/continuation pattern completing near the last bar."""
    n = len(df)
    if n < 40:
        return []
    try:
        highs, lows = _pivots(df)
        found = []
        found += _double_top_bottom(df, highs, lows, n)
        found += _head_shoulders(df, highs, lows, n)
        found += _flag(df, n)
        found += _triangle(df, highs, lows, n)
        return found
    except Exception:
        return []  # never let pattern detection break a signal
