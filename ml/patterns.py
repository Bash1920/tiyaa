"""Candlestick pattern detection and support/resistance levels (pure pandas)."""
import numpy as np
import pandas as pd

LOOKBACK = 5  # only report patterns in the most recent N candles


def _body(row):
    return abs(row["close"] - row["open"])


def _range(row):
    return max(row["high"] - row["low"], 1e-12)


def _upper_shadow(row):
    return row["high"] - max(row["open"], row["close"])


def _lower_shadow(row):
    return min(row["open"], row["close"]) - row["low"]


def _is_bull(row):
    return row["close"] > row["open"]


def _is_bear(row):
    return row["close"] < row["open"]


def detect_candlestick_patterns(df: pd.DataFrame) -> list:
    """Scan the last LOOKBACK candles for classic reversal patterns."""
    patterns = []
    n = len(df)
    if n < 3:
        return patterns

    avg_body = df["close"].sub(df["open"]).abs().tail(20).mean()
    if not np.isfinite(avg_body) or avg_body == 0:
        avg_body = df["close"].tail(20).mean() * 0.001 or 1e-9

    for i in range(max(2, n - LOOKBACK), n):
        cur = df.iloc[i]
        prev = df.iloc[i - 1]
        body, rng = _body(cur), _range(cur)
        up_sh, lo_sh = _upper_shadow(cur), _lower_shadow(cur)

        # Doji: tiny body relative to range
        if body <= 0.1 * rng:
            patterns.append(_p("Doji", "neutral", i, 55))

        # Hammer: small body top, long lower shadow (bullish after decline)
        if lo_sh >= 2 * body and up_sh <= 0.25 * body + 1e-12 and body > 0:
            direction = "bullish" if prev["close"] < prev["open"] else "neutral"
            patterns.append(_p("Hammer", direction, i, 70 if direction == "bullish" else 55))

        # Shooting Star: small body bottom, long upper shadow (bearish after advance)
        if up_sh >= 2 * body and lo_sh <= 0.25 * body + 1e-12 and body > 0:
            direction = "bearish" if prev["close"] > prev["open"] else "neutral"
            patterns.append(_p("Shooting Star", direction, i, 70 if direction == "bearish" else 55))

        # Engulfing
        if _is_bull(cur) and _is_bear(prev) and cur["close"] >= prev["open"] and cur["open"] <= prev["close"] and body > _body(prev):
            patterns.append(_p("Bullish Engulfing", "bullish", i, 75))
        if _is_bear(cur) and _is_bull(prev) and cur["open"] >= prev["close"] and cur["close"] <= prev["open"] and body > _body(prev):
            patterns.append(_p("Bearish Engulfing", "bearish", i, 75))

        # Morning / Evening Star (3-candle)
        if i >= 2:
            first = df.iloc[i - 2]
            mid = df.iloc[i - 1]
            if (
                _is_bear(first) and _body(first) > avg_body
                and _body(mid) < 0.5 * _body(first)
                and _is_bull(cur) and cur["close"] > (first["open"] + first["close"]) / 2
            ):
                patterns.append(_p("Morning Star", "bullish", i, 80))
            if (
                _is_bull(first) and _body(first) > avg_body
                and _body(mid) < 0.5 * _body(first)
                and _is_bear(cur) and cur["close"] < (first["open"] + first["close"]) / 2
            ):
                patterns.append(_p("Evening Star", "bearish", i, 80))

    return patterns


def _p(name, direction, index, confidence):
    return {"type": name, "direction": direction, "index": int(index), "confidence": confidence}


def find_support_resistance(df: pd.DataFrame, window: int = 10, max_levels: int = 4) -> list:
    """Local-extrema pivot levels, deduplicated by proximity, nearest-to-price first."""
    levels = []
    highs = df["high"].to_numpy()
    lows = df["low"].to_numpy()
    n = len(df)
    last_close = float(df["close"].iloc[-1])

    for i in range(window, n - window):
        seg_h = highs[i - window : i + window + 1]
        if highs[i] == seg_h.max():
            levels.append({"type": "resistance", "price": float(highs[i]), "index": int(i)})
        seg_l = lows[i - window : i + window + 1]
        if lows[i] == seg_l.min():
            levels.append({"type": "support", "price": float(lows[i]), "index": int(i)})

    # Deduplicate levels within 0.3% of each other, keep the most recent
    levels.sort(key=lambda l: l["index"], reverse=True)
    deduped = []
    for lv in levels:
        if all(abs(lv["price"] - d["price"]) / max(last_close, 1e-9) > 0.003 for d in deduped):
            deduped.append(lv)

    deduped.sort(key=lambda l: abs(l["price"] - last_close))
    return deduped[:max_levels]
