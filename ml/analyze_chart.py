#!/usr/bin/env python3
"""Chart analysis engine: indicators -> patterns -> aggregated trade signal.

Reads a JSON payload from stdin: {"symbol": str, "timeframe": str, "data": [OHLCV...]}
Each OHLCV item: {time: epoch_ms, open, high, low, close, volume}
Writes the signal result as JSON to stdout.
"""
import json
import os
import sys
from datetime import datetime, timezone

import numpy as np
import pandas as pd

import indicators
import market_state
import patterns as pat

# ---------------------------------------------------------------------------
# Exit parameters. These are the ONLY fitted numbers in the engine; the vote
# logic that picks direction is untouched by them.
#
# 'v2' (default) came out of a walk-forward fit: train on the oldest 60% of
# ~1000 1h bars, score on the unseen 40%, across BTC/ETH/XAU/SOL.
#     legacy  stop 1.0 / target 2.0  ->  OOS -0.050R, positive on 1 of 4
#     v2      stop 2.5 / target 1.5  ->  OOS +0.088R, positive on 4 of 4
# A 1xATR stop is inside 1h noise, so half of all trades were stopped out
# before the move resolved (50% loss rate -> 16% under v2). The near target
# and wide stop trade a high R:R for a high hit rate; roughly 43% of trades
# now expire flat at the end of the validity window, which is the cost of it.
#
# The old behaviour stays one env var away so the two can be compared on live
# signals instead of taken on trust:  TIYAA_EXITS=legacy
#
# 'be' MOVES its stop: same entry, target and initial stop as v2, but once price
# travels 'arm' x ATR in favour the stop is pulled to entry, so those exits cost
# 0R instead of -1R. It was built to attack v2's remaining 16% full losses.
#
# IT DOES NOT WORK. Measured on 3091 paired signals (1h, BTC/ETH/XAU/SOL), same
# signals and same bars, arming swept across its whole usable range:
#     arm 0.50xATR  +0.065R   paired -0.0262R  [-0.0387, -0.0137]
#     arm 0.75xATR  +0.067R   paired -0.0247R  [-0.0340, -0.0154]
#     arm 1.00xATR  +0.077R   paired -0.0146R  [-0.0215, -0.0076]
#     arm 1.25xATR  +0.087R   paired -0.0045R  [-0.0093, +0.0004]
#     arm 1.40xATR  +0.091R   paired -0.0010R  [-0.0041, +0.0022]
#     v2 (no arm)   +0.092R   baseline
# Monotone, and losing on all four instruments. At arm 1.0 it saved 47 losses but
# cost 148 wins: with the target only 1.5xATR out and the stop 2.5xATR away,
# price routinely dips back through entry on its way to target — v2 has room to
# sit through that, a breakeven stop does not. Arming later only converges on v2
# from below, so no setting in this family wins. The target caps the arm level,
# so there is nothing left to try here.
#
# Kept reachable (TIYAA_EXITS=be) because the finding is worth reproducing, not
# because it is a candidate. The moving-stop path in signalTiming.evaluateOutcome
# is inert unless arm_price is set.
# ---------------------------------------------------------------------------
_EXIT_PRESETS = {
    # stop/target/arm are multiples of ATR; arm=None means the stop never moves.
    "v2":     {"stop": 2.5, "target": 1.5, "arm": None},
    "be":     {"stop": 2.5, "target": 1.5, "arm": 1.0},
    "legacy": {"stop": 1.0, "target": 2.0, "arm": None},
}
EXIT_PROFILE = os.environ.get("TIYAA_EXITS", "v2").strip().lower()
if EXIT_PROFILE not in _EXIT_PRESETS:
    EXIT_PROFILE = "v2"
# The profile the active one is measured against. Only two travel with a signal
# because the store keeps one challenger slot per row; emitting all three would
# silently drop one.
# Default challenger is 'legacy': it already carries ~1650 paired historical rows,
# so it continues a real series. 'be' was measured and lost decisively (see above),
# so tracking it live would spend the one challenger slot on a settled question.
EXIT_CHALLENGER = os.environ.get("TIYAA_EXITS_VS", "legacy").strip().lower()
if EXIT_CHALLENGER not in _EXIT_PRESETS or EXIT_CHALLENGER == EXIT_PROFILE:
    EXIT_CHALLENGER = "legacy" if EXIT_PROFILE != "legacy" else "v2"

EXIT_STOP_MULT = _EXIT_PRESETS[EXIT_PROFILE]["stop"]
EXIT_TARGET_MULT = _EXIT_PRESETS[EXIT_PROFILE]["target"]
EXIT_ARM_MULT = _EXIT_PRESETS[EXIT_PROFILE]["arm"]


def _variant(name, entry, atr_val, signal, levels_for, price):
    """One profile's exit spec for the current signal. arm_price is the level at
    which a moving stop is pulled to entry; None for a fixed bracket."""
    p = _EXIT_PRESETS[name]
    sm, tm, arm = p["stop"], p["target"], p["arm"]
    target, stop = levels_for(sm, tm)
    arm_price = None
    if arm and signal in ("BUY", "SELL"):
        arm_price = entry + arm * atr_val if signal == "BUY" else entry - arm * atr_val
    return {
        "stop_mult": sm, "target_mult": tm, "arm_mult": arm,
        "target_price": price(target),
        "stop_loss": price(stop),
        "arm_price": price(arm_price) if arm_price is not None else None,
        # R:R is quoted against the INITIAL risk for both, so the two profiles
        # stay on the same scale. A breakeven stop changes realised outcomes,
        # not the size of the bet you placed.
        "risk_reward_ratio": round(tm / sm, 3),
    }


def build_dataframe(raw: list) -> pd.DataFrame:
    df = pd.DataFrame(raw)
    required = ["open", "high", "low", "close"]
    for col in required:
        if col not in df.columns:
            raise ValueError(f"missing column: {col}")
    if "volume" not in df.columns:
        df["volume"] = 0
    if "time" in df.columns:
        df["time"] = pd.to_datetime(df["time"], unit="ms", utc=True)
        df = df.set_index("time")
    df = df[["open", "high", "low", "close", "volume"]].astype(float)
    df = df.dropna(subset=["close"]).ffill()
    return df


def generate_signal(df: pd.DataFrame, candle_patterns: list, levels: list,
                    state: dict = None, htf_bias: str = None) -> dict:
    latest = df.iloc[-1]
    prev = df.iloc[-2]
    votes = []  # (side, weight, reason)

    def ok(*cols):
        return all(not pd.isna(latest[c]) and not pd.isna(prev[c]) for c in cols)

    # Each vote is tagged with an evidence family so the market state can scale
    # it: "reversion" evidence is trustworthy in ranges, "trend" evidence in
    # trends. Base weights below are unchanged from the original engine.
    def vote(side, weight, reason, family):
        votes.append((side, weight, reason, family))

    # RSI extremes (mean reversion)
    if ok("rsi"):
        if latest["rsi"] < 30:
            vote("BUY", 30, f"RSI oversold ({latest['rsi']:.1f})", "reversion")
        elif latest["rsi"] > 70:
            vote("SELL", 30, f"RSI overbought ({latest['rsi']:.1f})", "reversion")

    # MACD crossovers (trend/momentum)
    if ok("macd", "macd_signal"):
        if latest["macd"] > latest["macd_signal"] and prev["macd"] <= prev["macd_signal"]:
            vote("BUY", 25, "MACD bullish crossover", "trend")
        elif latest["macd"] < latest["macd_signal"] and prev["macd"] >= prev["macd_signal"]:
            vote("SELL", 25, "MACD bearish crossover", "trend")
        elif latest["macd_hist"] > 0 and latest["macd_hist"] > prev["macd_hist"]:
            vote("BUY", 10, "MACD momentum rising", "trend")
        elif latest["macd_hist"] < 0 and latest["macd_hist"] < prev["macd_hist"]:
            vote("SELL", 10, "MACD momentum falling", "trend")

    # Moving-average crosses and trend (trend)
    if ok("sma_20", "sma_50"):
        if latest["sma_20"] > latest["sma_50"] and prev["sma_20"] <= prev["sma_50"]:
            vote("BUY", 25, "Golden cross (SMA20 over SMA50)", "trend")
        elif latest["sma_20"] < latest["sma_50"] and prev["sma_20"] >= prev["sma_50"]:
            vote("SELL", 25, "Death cross (SMA20 under SMA50)", "trend")
        elif latest["close"] > latest["sma_20"] > latest["sma_50"]:
            vote("BUY", 10, "Uptrend: price above rising MAs", "trend")
        elif latest["close"] < latest["sma_20"] < latest["sma_50"]:
            vote("SELL", 10, "Downtrend: price below falling MAs", "trend")

    # Bollinger band touches (mean reversion)
    if ok("bb_upper", "bb_lower"):
        if latest["close"] <= latest["bb_lower"]:
            vote("BUY", 15, "Price at lower Bollinger band", "reversion")
        elif latest["close"] >= latest["bb_upper"]:
            vote("SELL", 15, "Price at upper Bollinger band", "reversion")

    # Candlestick patterns (pattern)
    for p in candle_patterns:
        if p["direction"] == "bullish":
            vote("BUY", p["confidence"] * 0.3, f"{p['type']} pattern", "pattern")
        elif p["direction"] == "bearish":
            vote("SELL", p["confidence"] * 0.3, f"{p['type']} pattern", "pattern")

    # Support/resistance proximity (level)
    entry = float(latest["close"])
    for lv in levels[:2]:
        dist = abs(entry - lv["price"]) / entry
        if dist < 0.005:
            if lv["type"] == "support":
                vote("BUY", 12, f"Price near support {lv['price']:.2f}", "level")
            else:
                vote("SELL", 12, f"Price near resistance {lv['price']:.2f}", "level")

    # --- Market-state weighting -----------------------------------------
    # Scale each vote by how reliable its evidence family is in the current
    # regime. Nothing is removed; weights shift so the right kind of evidence
    # leads in the right conditions.
    state_name = (state or {}).get("state", "unknown")
    weighted = []
    for side, w, reason, family in votes:
        weighted.append((side, w * market_state.weight_for(state_name, family), reason, family))
    votes = weighted

    # Higher-timeframe alignment (the honest version of "macro alignment" — it
    # is trend context, not economic data).
    #
    # MEASURED (2026-07-26): boosting aligned votes / damping opposed ones made
    # results WORSE on BTC, ETH and gold over ~40 days of 1h data, so the
    # multiplier is held at 1.0. The bias is still COMPUTED and REPORTED (it is
    # useful context for the reader and for the confirmation checklist) but it
    # does not alter the signal. Set HTF_ALIGN_BOOST above 0 to re-enable, then
    # re-run: node backend/backtest.js SYM 1h
    HTF_ALIGN_BOOST = 0.0
    if HTF_ALIGN_BOOST and htf_bias in ("BUY", "SELL"):
        votes = [
            (s, w * (1 + HTF_ALIGN_BOOST if s == htf_bias else 1 - HTF_ALIGN_BOOST), r, f)
            for (s, w, r, f) in votes
        ]

    buy_score = sum(w for s, w, _, _ in votes if s == "BUY")
    sell_score = sum(w for s, w, _, _ in votes if s == "SELL")
    total = buy_score + sell_score

    def calc_confidence(winner, loser):
        # Agreement (one-sidedness) scaled by evidence weight, so a lone weak
        # vote can't produce 90%+ confidence.
        agreement = (winner - loser) / max(total, 1)
        weight = min(winner / 80.0, 1.0)
        return min(50 + 45 * agreement * weight, 95)

    if total == 0:
        signal, confidence = "HOLD", 50.0
        reasons = ["No clear signals"]
    elif buy_score > sell_score * 1.25:
        signal = "BUY"
        confidence = calc_confidence(buy_score, sell_score)
        reasons = [r for s, _, r, _ in votes if s == "BUY"]
    elif sell_score > buy_score * 1.25:
        signal = "SELL"
        confidence = calc_confidence(sell_score, buy_score)
        reasons = [r for s, _, r, _ in votes if s == "SELL"]
    else:
        signal, confidence = "HOLD", 50.0
        reasons = ["Mixed signals: " + "; ".join(r for _, _, r, _ in votes[:2])]

    atr_val = latest["atr"] if not pd.isna(latest["atr"]) else entry * 0.02
    stop_mult, target_mult = EXIT_STOP_MULT, EXIT_TARGET_MULT

    def levels_for(sm, tm):
        """Exit levels for one profile. Direction and entry are already fixed —
        only where the target and stop sit changes, which is what makes the two
        profiles comparable on identical signals."""
        if signal == "BUY":
            return entry + tm * atr_val, entry - sm * atr_val
        if signal == "SELL":
            return entry - tm * atr_val, entry + sm * atr_val
        return entry * 1.01, entry * 0.99

    target, stop = levels_for(stop_mult, target_mult)

    # Price precision must scale with the instrument. A fixed 4 decimals is fine
    # for BTC (~65000) but destroys forex (EUR/USD ~1.1375, ATR ~0.0008) — the
    # rounded target/stop no longer honour the 2:1 ratio. Pick decimals from the
    # price magnitude so every instrument keeps its levels accurate.
    if entry >= 1000:
        price_dp = 2
    elif entry >= 100:
        price_dp = 3
    elif entry >= 1:
        price_dp = 5      # forex majors
    else:
        price_dp = 8      # sub-1 (small-cap crypto)

    def num(x, nd=4):
        return round(float(x), nd) if x is not None and np.isfinite(x) else None

    def price(x):
        return round(float(x), price_dp) if x is not None and np.isfinite(x) else None

    return {
        "signal": signal,
        "confidence": round(float(confidence), 1),
        "reason": "; ".join(reasons[:4]),
        "entry_price": price(entry),
        "target_price": price(target),
        "stop_loss": price(stop),
        # Derived, never hardcoded — a literal here silently lies the moment the
        # multiples change, and the integrity monitor compares stated vs actual.
        "risk_reward_ratio": round(target_mult / stop_mult, 3),
        # Every profile's levels on THIS signal, so both can be tracked in
        # parallel and scored against the same trades in the same conditions.
        # Sequential comparison ("run v2 for a month") confounds the profile
        # with whatever the market happened to do that month; this does not.
        "exit_variants": {
            name: _variant(name, entry, atr_val, signal, levels_for, price)
            for name in (EXIT_PROFILE, EXIT_CHALLENGER)
        },
        "exit_profile": EXIT_PROFILE,
        "exit_challenger": EXIT_CHALLENGER,
        # Present only when the ACTIVE profile moves its stop. The resolver needs
        # the price at which the stop jumps to entry; without it a moving-stop
        # profile would be scored as if its stop were static.
        "arm_price": price(entry + EXIT_ARM_MULT * atr_val) if EXIT_ARM_MULT and signal == "BUY"
        else (price(entry - EXIT_ARM_MULT * atr_val) if EXIT_ARM_MULT and signal == "SELL" else None),
        "market_state": state or {"state": "unknown"},
        "htf_bias": htf_bias,
        "patterns_detected": [p["type"] for p in candle_patterns],
        "levels": [{**lv, "price": price(lv["price"])} for lv in levels],
        "indicators": {
            "rsi": num(latest["rsi"], 2),
            "macd": num(latest["macd"]),
            "macd_signal": num(latest["macd_signal"]),
            "sma_20": price(latest["sma_20"]),
            "sma_50": price(latest["sma_50"]),
            "bb_upper": price(latest["bb_upper"]),
            "bb_lower": price(latest["bb_lower"]),
            "atr": price(latest["atr"]),
        },
    }


def _higher_tf_bias(df: pd.DataFrame, factor: int = 4) -> str:
    """Trend direction on a ~4x larger timeframe, from the same candles.

    Groups the series into blocks of `factor` bars (so 15m -> ~1h) and compares
    a fast vs slow average of those block closes. Returns "BUY" / "SELL" /
    None. This is trend context, NOT economic macro data.
    """
    try:
        closes = df["close"].to_numpy()
        if len(closes) < factor * 25:
            return None
        blocks = closes[: len(closes) // factor * factor].reshape(-1, factor)[:, -1]
        if len(blocks) < 25:
            return None
        fast = float(np.mean(blocks[-10:]))
        slow = float(np.mean(blocks[-25:]))
        if not np.isfinite(fast) or not np.isfinite(slow) or slow == 0:
            return None
        spread = (fast - slow) / slow
        if spread > 0.001:
            return "BUY"
        if spread < -0.001:
            return "SELL"
        return None  # flat higher timeframe — no bias either way
    except Exception:
        return None


def main():
    try:
        payload = json.load(sys.stdin)
        symbol = payload.get("symbol", "UNKNOWN")
        timeframe = payload.get("timeframe", "5m")
        data = payload.get("data", [])

        df = build_dataframe(data)
        if len(df) < 20:
            result = {"signal": "HOLD", "confidence": 0, "reason": "Insufficient data (<20 candles)"}
        else:
            df = indicators.add_all(df)
            candle_patterns = pat.detect_candlestick_patterns(df)
            levels = pat.find_support_resistance(df)
            state = market_state.detect_state(df)
            # Higher-timeframe bias: resample this series into ~4x larger bars
            # and read its trend. Honest "macro alignment" — trend context, not
            # economic data. Caller may also pass an explicit htf_bias.
            htf_bias = payload.get("htf_bias") or _higher_tf_bias(df)
            result = generate_signal(df, candle_patterns, levels, state, htf_bias)

        result.update(
            {
                "symbol": symbol,
                "timeframe": timeframe,
                "candles_analyzed": len(df),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "model_version": "rules-v1",
            }
        )
        print(json.dumps(result))
    except Exception as e:
        print(
            json.dumps(
                {
                    "signal": "ERROR",
                    "confidence": 0,
                    "reason": f"Processing error: {e}",
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
            )
        )
        sys.exit(1)


if __name__ == "__main__":
    main()
