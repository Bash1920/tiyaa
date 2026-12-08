"""SMC — Smart Money Concepts with candle entry confirmation.

Replaced CRT + TBS as Tiyaa's default engine on 8 Dec 2026, at the user's
request. CRT is recoverable from git history (ml/crt_signal.py).

SMC is usually read by eye. Here every step is a fixed rule, so the engine can
be measured and two runs on the same bars always agree.

THE MODEL (buy side; sell is the exact mirror)
----------------------------------------------
    1. BIAS       On the higher timeframe (5m->15m, 15m->1h, 1h->4h, 4h->1D,
                  1d->1W) the last break of structure was UP: a closed candle
                  closed above the last confirmed swing high. Buys only then.
    2. SWEEP      On the entry timeframe a bar's low trades below the most
                  recent confirmed swing low: sell-side liquidity taken.
    3. SHIFT      Within 15 bars, the first close above the last swing high
                  formed before the sweep (the lower high) is a bullish candle
                  whose body is at least 1 x ATR: a change of character made
                  with displacement. A weak first close above it is no setup.
    4. ZONE       The order block: the last down candle between the sweep and
                  the shift (its high-low range). If there is none, the fair
                  value gap the shift candle left (high of the bar before it to
                  low of the bar after it).
    5. DISCOUNT   The zone's midpoint sits in the lower half of the dealing
                  range, from the sweep low to the high made since the shift.
    6. RETURN     Within 20 bars of the shift price trades back into the zone.
                  A close below the sweep low first cancels the setup.
    7. CONFIRM    On a bar that trades into the zone and closes at or above its
                  bottom: a bullish engulfing candle, or a hammer (lower wick at
                  least 2 x the body, close in the top third of the bar).
    8. LEVELS     Entry: the next bar's open (the signal is on the confirmation
                  bar's close). Stop: 0.1 x ATR below the sweep low. Target: the
                  high made since the shift, the next liquidity above. A setup
                  with reward:risk below 1.5 is skipped and the reason reported.

Each setup is traded once, on its first confirmation. The parameters below were
fixed before measuring and are NOT fitted: tuning them to past bars would only
flatter the backtest.

NON-REPAINTING
--------------
Swing points are used only once confirmed (K bars after them), higher-timeframe
candles only once closed, and the signal only on the last completed bar.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

K = 3                 # swing point: higher/lower than the K bars on each side
HTF_K = 2             # the same on the higher timeframe
ATR_N = 14
DISPLACEMENT = 1.0    # shift candle body >= this x ATR
MAX_SHIFT = 15        # bars from the sweep to the shift
MAX_RETURN = 20       # bars from the shift to the confirmation
STOP_BUFFER = 0.1     # x ATR beyond the sweep extreme
MIN_RR = 1.5
WINDOW = 400          # bars looked at; production sends 200-300

HTF_RULE = {"5m": "15m", "15m": "1h", "1h": "4h", "4h": "1D", "1d": "1W"}
_PANDAS_RULE = {"15m": "15min", "1h": "1h", "4h": "4h", "1D": "1D", "1W": "W-MON"}
_SPAN = {"15m": pd.Timedelta(minutes=15), "1h": pd.Timedelta(hours=1), "4h": pd.Timedelta(hours=4),
         "1D": pd.Timedelta(days=1), "1W": pd.Timedelta(days=7)}
_TF_STEP = {"5m": pd.Timedelta(minutes=5), "15m": pd.Timedelta(minutes=15), "1h": pd.Timedelta(hours=1),
            "4h": pd.Timedelta(hours=4), "1d": pd.Timedelta(days=1)}


# ---------------------------------------------------------------- building blocks

def _atr(h, l, c, n=ATR_N):
    prev = np.concatenate([[c[0]], c[:-1]])
    tr = np.maximum(h - l, np.maximum(np.abs(h - prev), np.abs(l - prev)))
    return pd.Series(tr).ewm(alpha=1 / n, adjust=False).mean().to_numpy()


def _swings(h, l, k):
    """Indices of swing highs and lows (strict on the left, >= on the right)."""
    n = len(h)
    sh, sl = [], []
    for i in range(k, n - k):
        if h[i] > h[i - k:i].max() and h[i] >= h[i + 1:i + k + 1].max():
            sh.append(i)
        if l[i] < l[i - k:i].min() and l[i] <= l[i + 1:i + k + 1].min():
            sl.append(i)
    return sh, sl


def resample_htf(df: pd.DataFrame, rule: str, timeframe: str) -> pd.DataFrame:
    """HTF candles built from the entry-timeframe bars, closed candles only."""
    out = df.resample(_PANDAS_RULE[rule], label="left", closed="left").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last"}).dropna(subset=["close"])
    last_end = df.index[-1] + _TF_STEP.get(timeframe, pd.Timedelta(0))
    if len(out) and out.index[-1] + _SPAN[rule] > last_end:
        out = out.iloc[:-1]                            # still forming
    return out


def htf_bias(htf: pd.DataFrame):
    """'up' | 'down' | None from the last break of structure on closed HTF candles."""
    if len(htf) < 2 * HTF_K + 3:
        return None, None
    h, l, c = (htf[k].to_numpy(float) for k in ("high", "low", "close"))
    sh, sl = _swings(h, l, HTF_K)
    sh_at = {s + HTF_K: s for s in sh}                 # confirmed at s + K
    sl_at = {s + HTF_K: s for s in sl}
    level_h = level_l = None
    bias = level = None
    for t in range(len(c)):
        if t in sh_at:
            level_h = h[sh_at[t]]
        if t in sl_at:
            level_l = l[sl_at[t]]
        if level_h is not None and c[t] > level_h:
            bias, level, level_h = "up", float(level_h), None
        elif level_l is not None and c[t] < level_l:
            bias, level, level_l = "down", float(level_l), None
    return bias, level


def _bull_confirm(o, h, l, c, i):
    if c[i] > o[i] and c[i - 1] < o[i - 1] and c[i] >= o[i - 1] and o[i] <= c[i - 1]:
        return "bullish engulfing"
    rng = h[i] - l[i]
    body = abs(c[i] - o[i])
    if rng > 0 and (min(o[i], c[i]) - l[i]) >= 2 * body and (c[i] - l[i]) >= rng * 2 / 3:
        return "hammer"
    return None


def long_setups(o, h, l, c, atr):
    """Buy setups on these bars (a sell is this run on mirrored prices).

    Returns (fired, pending): fired = setups confirmed on the LAST bar;
    pending = setups still waiting for the return and confirmation.
    """
    n = len(c)
    sh, sl = _swings(h, l, K)
    # Most recent swing low CONFIRMED by each bar, and swing highs by index.
    last_sl = np.full(n, np.nan)
    j = 0
    cur = np.nan
    for i in range(n):
        while j < len(sl) and sl[j] + K <= i:
            cur = l[sl[j]]
            j += 1
        last_sl[i] = cur
    sh_arr = np.array(sh, dtype=int)

    fired, pending, seen = [], [], set()
    start = max(K + 2, n - 1 - MAX_SHIFT - MAX_RETURN - 2)
    for js in range(start, n - 1):
        lvl = last_sl[js - 1]
        if not np.isfinite(lvl) or l[js] >= lvl:
            continue                                    # no sweep on this bar
        prior = sh_arr[sh_arr < js]
        if not len(prior):
            continue
        s = int(prior[-1])
        H = h[s]                                        # the lower high to break
        m = None
        for t in range(js, min(js + MAX_SHIFT, n - 1) + 1):
            if c[t] > H:
                m = t
                break
        if m is None or s + K > m:
            continue
        if not (c[m] > o[m] and (c[m] - o[m]) >= DISPLACEMENT * atr[m]):
            continue                                    # break without displacement
        key = (m, round(float(H), 10))
        if key in seen:                                 # several sweep bars, one shift
            continue
        seen.add(key)
        sweep_low = float(l[js:m + 1].min())
        ob = [b for b in range(js, m) if c[b] < o[b]]
        if ob:
            b = ob[-1]
            zlo, zhi, ztype, first = float(l[b]), float(h[b]), "order block", m + 1
        elif m + 1 < n and l[m + 1] > h[m - 1]:
            zlo, zhi, ztype, first = float(h[m - 1]), float(l[m + 1]), "fair value gap", m + 2
        else:
            continue
        state = None
        for ci in range(first, min(m + MAX_RETURN, n - 1) + 1):
            if c[ci] < sweep_low:
                state = "cancelled"
                break
            if l[ci] <= zhi and c[ci] >= zlo:
                pat = _bull_confirm(o, h, l, c, ci)
                if pat:
                    top = float(h[m:ci].max())
                    disc = (zlo + zhi) / 2 <= sweep_low + 0.5 * (top - sweep_low)
                    state = "done"
                    if ci == n - 1:
                        fired.append({"sweep_bar": js, "swept_level": float(lvl), "sweep_extreme": sweep_low,
                                      "shift_bar": m, "shift_level": float(H), "zone_low": zlo, "zone_high": zhi,
                                      "zone_type": ztype, "confirmation": pat, "range_high": top,
                                      "discount": disc, "atr": float(atr[ci])})
                    break
        if state is None and n - 1 < m + MAX_RETURN:
            pending.append({"swept_level": float(lvl), "sweep_extreme": sweep_low, "shift_level": float(H),
                            "zone_low": zlo, "zone_high": zhi, "zone_type": ztype,
                            "bars_left": int(m + MAX_RETURN - (n - 1))})
    return fired, pending


# ---------------------------------------------------------------- engine entry point

def _mirror(setup):
    """Prices of a setup found on negated bars, back in real prices."""
    out = dict(setup)
    for k in ("swept_level", "sweep_extreme", "shift_level", "range_high"):
        if k in out:
            out[k] = -out[k]
    if "zone_low" in out:
        out["zone_low"], out["zone_high"] = -setup["zone_high"], -setup["zone_low"]
    if "confirmation" in out:
        out["confirmation"] = {"bullish engulfing": "bearish engulfing", "hammer": "shooting star"}[out["confirmation"]]
    return out


def analyse(df: pd.DataFrame, symbol: str, timeframe: str) -> dict:
    """Same result shape as the other engines, so callers are alike."""
    rule = HTF_RULE.get(timeframe)
    df = df.tail(WINDOW)
    price = float(df["close"].iloc[-1])
    base = {
        "symbol": symbol, "timeframe": timeframe, "engine": "smc",
        "model_version": f"smc:{timeframe}->{rule or '?'}",
        "entry_price": price, "target_price": None, "stop_loss": None, "risk_reward_ratio": None,
    }
    hold = lambda reason, **extra: {**base, "signal": "HOLD", "confidence": 0, "reason": reason,
                                    "smc": {"htf": rule, **extra}}
    if not rule:
        return {**base, "signal": "HOLD", "confidence": 0,
                "reason": f"SMC has no higher timeframe mapped for {timeframe}"}
    if len(df) < 60:
        return hold(f"SMC needs at least 60 candles, got {len(df)}")

    bias, bos = htf_bias(resample_htf(df, rule, timeframe))
    if bias is None:
        return hold(f"No break of structure yet on the closed {rule} candles, so no bias and no trade")

    o, h, l, c = (df[k].to_numpy(float) for k in ("open", "high", "low", "close"))
    atr = _atr(h, l, c)
    if bias == "up":
        fired, pending = long_setups(o, h, l, c, atr)
        side = "BUY"
    else:
        fired, pending = long_setups(-o, -l, -h, -c, atr)
        fired, pending = [_mirror(x) for x in fired], [_mirror(x) for x in pending]
        side = "SELL"
    sgn = 1 if side == "BUY" else -1
    word = "bullish" if side == "BUY" else "bearish"
    head = f"{rule} structure is {word} (last close beyond {bos:.6g})"
    extra = {"bias": bias, "bos_level": bos}

    if not fired:
        if pending:
            p = pending[-1]
            return hold(f"{head}. {side.title()} setup in progress: liquidity swept at {p['swept_level']:.6g}, "
                        f"structure shifted beyond {p['shift_level']:.6g}. Waiting for price to return to the "
                        f"{p['zone_type']} {p['zone_low']:.6g}-{p['zone_high']:.6g} and a "
                        f"{'bullish engulfing or hammer' if side == 'BUY' else 'bearish engulfing or shooting star'} "
                        f"candle (up to {p['bars_left']} more bars).", **extra, pending=p)
        return hold(f"{head}. No {side.lower()} setup: no liquidity sweep followed by a structure shift "
                    f"in the last {MAX_SHIFT + MAX_RETURN} bars.", **extra)

    s = fired[-1]
    if not s["discount"]:
        return hold(f"{head}. A {s['confirmation']} formed in the {s['zone_type']}, but the zone is in the "
                    f"{'premium' if side == 'BUY' else 'discount'} half of the move, so it is skipped.", **extra, setup=s)
    stop = s["sweep_extreme"] - sgn * STOP_BUFFER * s["atr"]
    target = s["range_high"]
    risk, reward = (price - stop) * sgn, (target - price) * sgn
    if risk <= 0 or reward <= 0:
        return hold(f"{head}. A {s['confirmation']} formed, but price is already beyond "
                    f"{'its stop' if risk <= 0 else 'its target'}.", **extra, setup=s)
    rr = reward / risk
    if rr < MIN_RR:
        return hold(f"{head}. A {s['confirmation']} formed in the {s['zone_type']}, but reward:risk is "
                    f"{rr:.2f} (below {MIN_RR}), so it is skipped.", **extra, setup=s)

    # Confidence is the setup's geometry, not a probability: more room to the
    # target per unit of risk scores higher. It has not been calibrated.
    confidence = round(min(90.0, 40 + 15 * min(rr, 3.0)), 1)
    reason = (f"{head}. Liquidity swept at {s['swept_level']:.6g} (extreme {s['sweep_extreme']:.6g}), "
              f"structure shifted beyond {s['shift_level']:.6g} with displacement, price returned to the "
              f"{s['zone_type']} {s['zone_low']:.6g}-{s['zone_high']:.6g} and printed a {s['confirmation']}. "
              f"{side} toward {target:.6g}.")
    return {
        **base,
        "signal": side,
        "confidence": confidence,
        "reason": reason,
        "entry_price": round(price, 6),
        "stop_loss": round(stop, 6),
        "target_price": round(target, 6),
        "risk_reward_ratio": round(rr, 3),
        "key_factors": [f"{rule} bias {bias}", "liquidity sweep", "structure shift with displacement",
                        s["zone_type"], s["confirmation"], f"R:R {rr:.2f}"],
        "smc": {"htf": rule, **extra, "swept_level": round(s["swept_level"], 6),
                "sweep_extreme": round(s["sweep_extreme"], 6), "shift_level": round(s["shift_level"], 6),
                "zone_low": round(s["zone_low"], 6), "zone_high": round(s["zone_high"], 6),
                "zone_type": s["zone_type"], "confirmation": s["confirmation"], "rr_below_1": False},
    }
