"""CRT + TBS — Candle Range Theory with a Turtle-Body (wick-only) sweep filter.

THE MODEL
---------
A higher-timeframe candle defines a range. The next HTF candle reaches beyond one
side of it, taking the liquidity resting there, and is then rejected. The trade
is against the sweep, toward the other side of the range.

    1. RANGE      previous completed HTF candle -> range_high, range_low
    2. SWEEP      next HTF candle's wick exceeds range_high or range_low
    3. TBS        the BODY must close back INSIDE the range. A body that closes
                  beyond the level is continuation, not a rejection, and this is
                  the whole filter: it separates "liquidity taken and refused"
                  from "level broken and accepted".
    4. ENTRY      opposite the sweep, on the first LTF bar after the HTF close
    5. STOP       beyond the sweep extreme
    6. TARGET     the opposite side of the range

WHY LEVELS ARE STRUCTURAL, NOT ATR
----------------------------------
The other two engines place a stop at 1xATR and a target at 2xATR, so R:R is
always 2.0 and carries no information. CRT has its own levels — the sweep wick
and the far side of the range — so R:R varies per setup and is real. A setup
whose target sits closer than its stop is a genuinely bad setup, and this engine
reports that rather than hiding it behind a fixed ratio.

NON-REPAINTING
--------------
Everything is evaluated on CLOSED HTF candles. A sweep is only a sweep once the
candle that made it has finished — mid-candle, a body that is currently inside
the range can still close outside it, which would invert the signal. Evaluating
live would produce a setup that appears and disappears within the hour.
"""
from __future__ import annotations

import pandas as pd

# How far beyond the sweep extreme the stop sits, as a fraction of the range.
# Zero would place the stop exactly on the wick, where a one-tick overshoot takes
# it out; this is a buffer, not a fitted parameter.
STOP_BUFFER = 0.05

# Below this the trade risks more than it can win. Reported, not silently
# dropped — a filter you cannot see is one you cannot evaluate.
MIN_RR = 1.0

HTF_RULE = {
    "15m": "1h", "5m": "15m", "1h": "4h", "4h": "1D", "1d": "1W",
}
_PANDAS_RULE = {"1h": "1h", "15m": "15min", "4h": "4h", "1D": "1D", "1W": "1W"}


def resample_htf(df: pd.DataFrame, rule: str) -> pd.DataFrame:
    """Build HTF candles from the LTF series so both come from one feed and are
    aligned by construction. Fetching them separately invites boundary drift."""
    r = _PANDAS_RULE.get(rule, rule)
    out = df.resample(r, label="left", closed="left").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}
    ).dropna(subset=["close"])
    return out


def find_setup(htf: pd.DataFrame) -> dict | None:
    """Look at the two most recent CLOSED HTF candles."""
    if len(htf) < 2:
        return None

    rng = htf.iloc[-2]      # the range
    swp = htf.iloc[-1]      # the candle that may have swept it

    range_high = float(rng["high"])
    range_low = float(rng["low"])
    if range_high <= range_low:
        return None

    body_high = max(float(swp["open"]), float(swp["close"]))
    body_low = min(float(swp["open"]), float(swp["close"]))

    swept_high = float(swp["high"]) > range_high
    swept_low = float(swp["low"]) < range_low

    # Both sides taken in one candle is not a rejection of either — it is an
    # expansion candle, and the model has nothing to say about it.
    if swept_high and swept_low:
        return {"skip": "both sides swept — expansion, not a sweep"}
    if not (swept_high or swept_low):
        return {"skip": "no sweep of the previous range"}

    if swept_high:
        # TBS: the body must have closed back inside. A body above the level is
        # acceptance of the breakout, which is the opposite trade.
        if body_high > range_high:
            return {"skip": "body closed ABOVE the range — breakout accepted, not swept"}
        side = "SELL"
        sweep_extreme = float(swp["high"])
        stop = sweep_extreme + STOP_BUFFER * (range_high - range_low)
        target = range_low
    else:
        if body_low < range_low:
            return {"skip": "body closed BELOW the range — breakdown accepted, not swept"}
        side = "BUY"
        sweep_extreme = float(swp["low"])
        stop = sweep_extreme - STOP_BUFFER * (range_high - range_low)
        target = range_high

    entry = float(swp["close"])
    risk = abs(entry - stop)
    reward = abs(target - entry)
    if risk <= 0:
        return {"skip": "zero risk — stop equals entry"}

    # A target already passed at entry is not a trade.
    if (side == "BUY" and target <= entry) or (side == "SELL" and target >= entry):
        return {"skip": "price closed beyond the target — range already covered"}

    return {
        "side": side,
        "entry": entry,
        "stop": stop,
        "target": target,
        "risk": risk,
        "reward": reward,
        "rr": reward / risk,
        "range_high": range_high,
        "range_low": range_low,
        "sweep_extreme": sweep_extreme,
        "swept": "high" if swept_high else "low",
    }


def analyse(df: pd.DataFrame, symbol: str, timeframe: str) -> dict:
    """Same result shape as the rules and LLM engines, so callers are alike."""
    rule = HTF_RULE.get(timeframe)
    base = {
        "symbol": symbol,
        "timeframe": timeframe,
        "engine": "crt",
        "model_version": f"crt-tbs:{timeframe}->{rule or '?'}",
        "entry_price": float(df["close"].iloc[-1]),
        "target_price": None, "stop_loss": None, "risk_reward_ratio": None,
    }
    if not rule:
        return {**base, "signal": "HOLD", "confidence": 0,
                "reason": f"CRT has no higher timeframe mapped for {timeframe}"}

    htf = resample_htf(df, rule)
    setup = find_setup(htf)

    if setup is None:
        return {**base, "signal": "HOLD", "confidence": 0,
                "reason": f"not enough {rule} candles to form a range"}
    if "skip" in setup:
        return {**base, "signal": "HOLD", "confidence": 0,
                "reason": f"No CRT setup on the last {rule} candle: {setup['skip']}",
                "crt": {"htf": rule, "htf_candles": len(htf)}}

    rr = setup["rr"]

    # Confidence is derived from the SETUP GEOMETRY, not from a model's opinion:
    # how much room the trade has relative to what it risks, and how shallow the
    # sweep was. A deep sweep that barely closed back inside is a weaker
    # rejection than a shallow one.
    sweep_depth = abs(setup["sweep_extreme"] -
                      (setup["range_high"] if setup["swept"] == "high" else setup["range_low"]))
    range_size = setup["range_high"] - setup["range_low"]
    shallowness = max(0.0, 1.0 - (sweep_depth / range_size)) if range_size > 0 else 0.0
    confidence = round(min(95.0, 40 + 20 * min(rr, 3.0) + 15 * shallowness), 1)

    reason = (f"{rule} candle swept the previous {setup['swept']} "
              f"({setup['range_high'] if setup['swept'] == 'high' else setup['range_low']:.4f}) "
              f"and closed its body back inside the range — {setup['side']} toward "
              f"{setup['target']:.4f}")
    if rr < MIN_RR:
        reason += f". WARNING: reward:risk is {rr:.2f} — this setup risks more than it can win"

    return {
        **base,
        "signal": setup["side"],
        "confidence": confidence,
        "reason": reason,
        "entry_price": round(setup["entry"], 6),
        "target_price": round(setup["target"], 6),
        "stop_loss": round(setup["stop"], 6),
        "risk_reward_ratio": round(rr, 3),
        "key_factors": [
            f"swept {setup['swept']} of prior {rule} range",
            "body closed back inside (TBS)",
            f"R:R {rr:.2f}",
        ],
        "crt": {
            "htf": rule,
            "range_high": round(setup["range_high"], 6),
            "range_low": round(setup["range_low"], 6),
            "sweep_extreme": round(setup["sweep_extreme"], 6),
            "swept": setup["swept"],
            "rr_below_1": rr < MIN_RR,
        },
    }
