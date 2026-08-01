"""EMA signal-line filter — the settings from the reference indicator, as a gate.

Implements, per the spec:
  - Signal EMA length (default 21), price above = long side, below = short side
  - EMA slope confirmation: the line must be rising for buys, falling for sells
  - Min ADX to confirm trend (default 20)
  - Regime hysteresis: once trending, ADX must fall a band (default 4) BELOW the
    threshold before the regime flips back. Without it, ADX oscillating around
    20 flips the regime on almost every bar and the filter becomes noise.
  - Bar-close confirmation (non-repainting): every read uses CLOSED bars only.
    The forming bar is excluded, so a signal cannot appear and then vanish.
  - Higher-timeframe trend agreement (optional; measured separately because an
    earlier HTF experiment on this engine made results worse)
  - Auto-optimise per timeframe: 5m/15m/1h presets

Everything here is a FILTER. It never creates a signal and never votes — the
only role the measurements have ever supported on this engine is exclusion.
"""
import numpy as np
import pandas as pd

# Per-timeframe presets for "auto-optimize". Faster timeframes are noisier, so
# they get a longer EMA and a higher ADX bar to clear; 1h can afford to be
# closer to the classic 21/20.
AUTO_PRESETS = {
    "5m":  {"ema_len": 34, "min_adx": 25, "hysteresis": 5},
    "15m": {"ema_len": 21, "min_adx": 22, "hysteresis": 4},
    "1h":  {"ema_len": 21, "min_adx": 20, "hysteresis": 4},
    "1d":  {"ema_len": 21, "min_adx": 18, "hysteresis": 4},
}
DEFAULTS = {"ema_len": 21, "min_adx": 20, "hysteresis": 4}


def settings_for(timeframe: str, auto: bool = True, manual: dict = None) -> dict:
    if manual:
        return {**DEFAULTS, **manual}
    if auto:
        return AUTO_PRESETS.get(timeframe, DEFAULTS)
    return DEFAULTS


def _wilder_adx(df: pd.DataFrame, period: int = 14) -> float:
    """Wilder's ADX on closed bars. Returns NaN when there is not enough data."""
    h, l, c = df["high"], df["low"], df["close"]
    up = h.diff()
    dn = -l.diff()
    plus_dm = np.where((up > dn) & (up > 0), up, 0.0)
    minus_dm = np.where((dn > up) & (dn > 0), dn, 0.0)
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / period, adjust=False).mean()
    plus_di = 100 * pd.Series(plus_dm, index=df.index).ewm(alpha=1 / period, adjust=False).mean() / atr
    minus_di = 100 * pd.Series(minus_dm, index=df.index).ewm(alpha=1 / period, adjust=False).mean() / atr
    dx = 100 * (plus_di - minus_di).abs() / (plus_di + minus_di).replace(0, np.nan)
    adx = dx.ewm(alpha=1 / period, adjust=False).mean()
    v = adx.iloc[-1]
    return float(v) if pd.notna(v) else float("nan")


def _regime_with_hysteresis(adx_series: pd.Series, min_adx: float, band: float) -> bool:
    """Is the market trending, with hysteresis applied over the series?

    Enter 'trending' when ADX >= min_adx; leave it only when ADX < min_adx - band.
    Between those two levels the previous state persists, which is the whole
    point: a bare threshold flips on every wobble around it.
    """
    trending = False
    for v in adx_series:
        if pd.isna(v):
            continue
        if trending:
            if v < min_adx - band:
                trending = False
        elif v >= min_adx:
            trending = True
    return trending


def analyse(df: pd.DataFrame, timeframe: str = "1h", auto: bool = True,
            manual: dict = None, slope_lookback: int = 3) -> dict:
    """EMA signal-line read on CLOSED bars only.

    The caller passes the full frame; the last row may be a forming bar, so it is
    dropped. That is what 'non-repainting' means here — the same bar always gives
    the same answer, because the answer never depends on an unfinished candle.
    """
    cfg = settings_for(timeframe, auto, manual)
    closed = df.iloc[:-1] if len(df) > 1 else df
    if len(closed) < cfg["ema_len"] + 20:
        return {"ok": False, "reason": "insufficient closed bars", **cfg}

    ema = closed["close"].ewm(span=cfg["ema_len"], adjust=False).mean()
    price = float(closed["close"].iloc[-1])
    ema_now = float(ema.iloc[-1])
    ema_then = float(ema.iloc[-1 - slope_lookback])
    slope = ema_now - ema_then

    adx_now = _wilder_adx(closed)
    # Recompute the ADX series once so hysteresis can walk it.
    h, l, c = closed["high"], closed["low"], closed["close"]
    up, dn = h.diff(), -l.diff()
    plus_dm = np.where((up > dn) & (up > 0), up, 0.0)
    minus_dm = np.where((dn > up) & (dn > 0), dn, 0.0)
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / 14, adjust=False).mean()
    pdi = 100 * pd.Series(plus_dm, index=closed.index).ewm(alpha=1 / 14, adjust=False).mean() / atr
    mdi = 100 * pd.Series(minus_dm, index=closed.index).ewm(alpha=1 / 14, adjust=False).mean() / atr
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)
    adx_series = dx.ewm(alpha=1 / 14, adjust=False).mean().tail(60)

    trending = _regime_with_hysteresis(adx_series, cfg["min_adx"], cfg["hysteresis"])

    return {
        "ok": True,
        "ema": round(ema_now, 8),
        "price": round(price, 8),
        "side": "BUY" if price > ema_now else "SELL",
        "slope": round(slope, 8),
        "slope_dir": "rising" if slope > 0 else ("falling" if slope < 0 else "flat"),
        "adx": round(adx_now, 2) if adx_now == adx_now else None,
        "trending": trending,
        **cfg,
    }


def agrees_with(ema: dict, side: str, require_slope: bool = True,
                require_trend: bool = True, htf_bias: str = None,
                require_htf: bool = False) -> bool:
    """Does the EMA signal line permit this direction?

    Each requirement is separable so the contribution of each can be measured
    rather than assumed — the reference indicator ships them all on by default,
    which hides which ones are doing the work.
    """
    if not ema.get("ok"):
        return False
    if ema["side"] != side:
        return False
    if require_slope:
        want = "rising" if side == "BUY" else "falling"
        if ema["slope_dir"] != want:
            return False
    if require_trend and not ema.get("trending"):
        return False
    if require_htf and htf_bias in ("BUY", "SELL") and htf_bias != side:
        return False
    return True
