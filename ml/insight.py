"""Descriptive multi-timeframe analysis for the /analyze dashboard.

Reads from stdin:
    {"symbol": "NIFTY", "primary": "1h",
     "frames": {"15m": [OHLCV...], "1h": [...], "1d": [...], "1w": [...]}}

Writes one JSON object to stdout. Nothing here is a signal and nothing is
stored: it describes where price sits relative to its averages, momentum,
volatility and nearby levels, one read at a time.

Deliberately NO aggregate score. DEVELOPMENT.md section 5 measured an
"N of 5 reads agree" tally on 3047 signals and found r = -0.0009 with the
outcome, so showing a combined bullish/bearish number would imply confidence
the data does not support. Each read is reported on its own.
"""
import json
import math
import sys

import numpy as np
import pandas as pd

from indicators import add_all, sma, ema
from patterns import detect_candlestick_patterns, find_support_resistance


def build_dataframe(raw: list) -> pd.DataFrame:
    df = pd.DataFrame(raw)
    for col in ("open", "high", "low", "close"):
        if col not in df.columns:
            raise ValueError(f"missing column: {col}")
    if "volume" not in df.columns:
        df["volume"] = 0
    if "time" in df.columns:
        df["time"] = pd.to_datetime(df["time"], unit="ms", utc=True)
        df = df.set_index("time")
    df = df[["open", "high", "low", "close", "volume"]].astype(float)
    return df.dropna(subset=["close"]).ffill()

CHART_BARS = 150


def _f(x, nd=None):
    """Float or None — NaN/inf become None so the JSON stays valid."""
    if x is None:
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(v):
        return None
    return round(v, nd) if nd is not None else v


def _pct(a, b):
    a, b = _f(a), _f(b)
    if a is None or b in (None, 0):
        return None
    return (a - b) / b * 100.0


def _side(price, ref):
    """'above' / 'below' / None."""
    if price is None or ref is None:
        return None
    return "above" if price >= ref else "below"


def rsi_label(v):
    if v is None:
        return None
    if v >= 70:
        return "overbought"
    if v >= 55:
        return "strong"
    if v > 45:
        return "neutral"
    if v > 30:
        return "weak"
    return "oversold"


def trend_label(close, s20, s50):
    """Plain description of price vs the 20/50 averages.

    'up'    : price above both and SMA20 above SMA50
    'down'  : price below both and SMA20 below SMA50
    'mixed' : anything else (including converging averages)
    """
    if None in (close, s20, s50):
        return None
    if close > s20 > s50:
        return "up"
    if close < s20 < s50:
        return "down"
    return "mixed"


def macd_cross_age(hist: pd.Series):
    """Bars since the MACD histogram last changed sign, and which way."""
    h = hist.dropna()
    if len(h) < 2:
        return None, None
    sign = np.sign(h.to_numpy())
    last = sign[-1]
    for k in range(len(sign) - 2, -1, -1):
        if sign[k] != last:
            return int(len(sign) - 1 - k), ("bullish" if last > 0 else "bearish")
    return None, ("bullish" if last > 0 else "bearish")


def analyse_frame(raw: list, tf: str, chart: bool):
    df = build_dataframe(raw)
    if len(df) < 30:
        return {"timeframe": tf, "error": f"only {len(df)} bars — not enough to analyse"}

    df = add_all(df)
    df["sma_200"] = sma(df["close"], 200)
    df["ema_21"] = ema(df["close"], 21)
    last = df.iloc[-1]
    prev = df.iloc[-2]

    close = _f(last["close"])
    s20, s50, s200 = _f(last["sma_20"]), _f(last["sma_50"]), _f(last["sma_200"])
    rsi_v = _f(last["rsi"], 1)
    atr_v = _f(last["atr"])
    bb_u, bb_l = _f(last["bb_upper"]), _f(last["bb_lower"])
    pct_b = None
    if None not in (bb_u, bb_l, close) and bb_u != bb_l:
        pct_b = (close - bb_l) / (bb_u - bb_l)

    # EMA21 slope over 5 bars, as % of price — direction of the short trend.
    ema21 = df["ema_21"].dropna()
    ema_slope = _pct(ema21.iloc[-1], ema21.iloc[-6]) if len(ema21) > 6 else None

    vol = df["volume"]
    vol_avg = _f(vol.tail(21).iloc[:-1].mean())
    vol_ratio = (_f(last["volume"]) / vol_avg) if vol_avg else None

    cross_age, cross_dir = macd_cross_age(df["macd_hist"])

    levels = find_support_resistance(df, window=5 if len(df) < 120 else 10, max_levels=6)
    for lv in levels:
        lv["distance_pct"] = _f(_pct(lv["price"], close), 2)
        lv["distance_atr"] = _f((lv["price"] - close) / atr_v, 2) if atr_v else None
        lv.pop("index", None)
    supports = sorted([l for l in levels if l["price"] < close], key=lambda l: -l["price"])
    resistances = sorted([l for l in levels if l["price"] >= close], key=lambda l: l["price"])

    n = len(df)
    recent = [p for p in detect_candlestick_patterns(df) if p["index"] >= n - 3]
    for p in recent:
        p["bars_ago"] = int(n - 1 - p.pop("index"))
        p.pop("confidence", None)

    out = {
        "timeframe": tf,
        "bars": int(n),
        "last_time": int(df.index[-1].value // 1_000_000) if isinstance(df.index, pd.DatetimeIndex) else None,
        "close": close,
        "change_pct": _f(_pct(last["close"], prev["close"]), 2),
        "range_high": _f(df["high"].max()),
        "range_low": _f(df["low"].min()),
        "trend": {
            "label": trend_label(close, s20, s50),
            "sma20": s20, "sma50": s50, "sma200": s200,
            "vs_sma20": _side(close, s20),
            "vs_sma50": _side(close, s50),
            "vs_sma200": _side(close, s200),
            "sma20_vs_sma50": _side(s20, s50),
            "ema21_slope_pct": _f(ema_slope, 3),
        },
        "momentum": {
            "rsi": rsi_v,
            "rsi_label": rsi_label(rsi_v),
            "macd": _f(last["macd"]),
            "macd_signal": _f(last["macd_signal"]),
            "macd_hist": _f(last["macd_hist"]),
            "macd_side": cross_dir,
            "macd_cross_bars_ago": cross_age,
        },
        "volatility": {
            "atr": atr_v,
            "atr_pct": _f(_pct(close + atr_v, close), 3) if atr_v else None,
            "bb_upper": bb_u, "bb_lower": bb_l,
            "bb_pct_b": _f(pct_b, 3),
        },
        "volume": {
            "last": _f(last["volume"]),
            "avg20": vol_avg,
            "ratio": _f(vol_ratio, 2),
            "available": bool(vol.tail(20).sum() > 0),
        },
        "levels": {"support": supports, "resistance": resistances},
        "patterns": recent,
    }

    if chart:
        tail = df.tail(CHART_BARS)
        out["chart"] = {
            "time": [int(t.value // 1_000_000) for t in tail.index] if isinstance(tail.index, pd.DatetimeIndex) else list(range(len(tail))),
            "open": [_f(v) for v in tail["open"]],
            "high": [_f(v) for v in tail["high"]],
            "low": [_f(v) for v in tail["low"]],
            "close": [_f(v) for v in tail["close"]],
            "volume": [_f(v) for v in tail["volume"]],
            "sma20": [_f(v) for v in tail["sma_20"]],
            "sma50": [_f(v) for v in tail["sma_50"]],
            "bb_upper": [_f(v) for v in tail["bb_upper"]],
            "bb_lower": [_f(v) for v in tail["bb_lower"]],
            "rsi": [_f(v, 2) for v in tail["rsi"]],
        }
    return out


def year_range(raw_daily):
    """52-week high/low from daily bars, if we have them."""
    if not raw_daily:
        return None
    df = build_dataframe(raw_daily)
    # By calendar, not bar count: 252 bars is a year for stocks but only ~8
    # months for crypto, which trades every day.
    if isinstance(df.index, pd.DatetimeIndex):
        df = df[df.index >= df.index[-1] - pd.Timedelta(days=365)]
    else:
        df = df.tail(252)
    if len(df) < 20:
        return None
    hi, lo, c = float(df["high"].max()), float(df["low"].min()), float(df["close"].iloc[-1])
    return {
        "high": _f(hi), "low": _f(lo),
        "from_high_pct": _f(_pct(c, hi), 2),
        "from_low_pct": _f(_pct(c, lo), 2),
        "position": _f((c - lo) / (hi - lo), 3) if hi != lo else None,
        "days": int(len(df)),
    }


def main():
    try:
        payload = json.load(sys.stdin)
        primary = payload.get("primary", "1h")
        frames = payload.get("frames", {})
        result = {"symbol": payload.get("symbol"), "primary": primary, "frames": {}}
        for tf, raw in frames.items():
            try:
                result["frames"][tf] = analyse_frame(raw, tf, chart=(tf == primary))
            except Exception as e:  # one bad frame must not sink the others
                result["frames"][tf] = {"timeframe": tf, "error": str(e)}
        result["year_range"] = year_range(frames.get("1d"))
        print(json.dumps(result))
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
