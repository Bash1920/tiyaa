#!/usr/bin/env python3
"""Backtester: replays the SAME signal engine over history and sweeps
stop/target/confluence settings to find which actually performed best.

Reads {symbol, timeframe, candles, params} from stdin, prints ranked results.
It reuses generate_signal from analyze_chart.py so the signals it tests are
identical to the live ones — only the exit parameters and a confluence filter
are varied. Expectancy is reported in R multiples (R = the risk you took), which
is the honest measure: a low win rate can still be profitable at high R:R, and
a high win rate can lose money at poor R:R.
"""
import json
import sys

import numpy as np
import pandas as pd

import indicators
import patterns as pat
import market_state
from analyze_chart import build_dataframe, generate_signal, _higher_tf_bias


def confluence_score(sig):
    """Objective checks only (no vision, no freshness — always fresh at signal)."""
    ind = sig.get("indicators", {}) or {}
    side = sig["signal"]
    if side not in ("BUY", "SELL"):
        return 0
    checks = []
    checks.append((sig.get("confidence") or 0) >= 60)
    if ind.get("sma_20") is not None and ind.get("sma_50") is not None:
        up = ind["sma_20"] > ind["sma_50"]
        checks.append((side == "BUY" and up) or (side == "SELL" and not up))
    else:
        checks.append(False)
    if ind.get("rsi") is not None:
        checks.append(ind["rsi"] < 60 if side == "BUY" else ind["rsi"] > 40)
    else:
        checks.append(False)
    if ind.get("macd") is not None and ind.get("macd_signal") is not None:
        bull = ind["macd"] > ind["macd_signal"]
        checks.append((side == "BUY" and bull) or (side == "SELL" and not bull))
    else:
        checks.append(False)
    checks.append(len(sig.get("patterns_detected", [])) > 0)
    return sum(bool(c) for c in checks)


def simulate(after, side, target, stop, bars_valid):
    """Walk forward candle-by-candle; conservative (stop wins a same-bar tie)."""
    for i, c in enumerate(after[:bars_valid]):
        if side == "BUY":
            if c["low"] <= stop:
                return "lost"
            if c["high"] >= target:
                return "won"
        else:
            if c["high"] >= stop:
                return "lost"
            if c["low"] <= target:
                return "won"
    return "expired"


def collect_signals(candles, warmup):
    """Run the live engine at each historical bar; return the directional ones."""
    df = indicators.add_all(build_dataframe(candles))
    n = len(df)
    out = []
    for i in range(warmup, n - 1):
        sub = df.iloc[: i + 1]
        pats = pat.detect_candlestick_patterns(sub)
        levels = pat.find_support_resistance(sub)
        # Mirror the live path: state + higher-timeframe bias are computed from
        # data available AT THAT BAR only (no look-ahead).
        state = market_state.detect_state(sub)
        htf = _higher_tf_bias(sub)
        sig = generate_signal(sub, pats, levels, state, htf)
        if sig["signal"] not in ("BUY", "SELL"):
            continue
        atr = (sig.get("indicators") or {}).get("atr")
        if not atr or atr <= 0:
            continue
        out.append({
            "i": i,
            "side": sig["signal"],
            "entry": float(df["close"].iloc[i]),
            "atr": float(atr),
            "score": confluence_score(sig),
        })
    return out, n


def run(candles, stop_mults, target_mults, min_confs, bars_valid, warmup):
    signals, n = collect_signals(candles, warmup)
    combos = []
    for sm in stop_mults:
        for tm in target_mults:
            for mc in min_confs:
                wins = losses = exp = 0
                r_sum = 0.0
                for b in signals:
                    if b["score"] < mc:
                        continue
                    entry, atr, side = b["entry"], b["atr"], b["side"]
                    if side == "BUY":
                        target, stop = entry + tm * atr, entry - sm * atr
                    else:
                        target, stop = entry - tm * atr, entry + sm * atr
                    oc = simulate(candles[b["i"] + 1:], side, target, stop, bars_valid)
                    if oc == "won":
                        wins += 1
                        r_sum += tm / sm      # reward-to-risk in R
                    elif oc == "lost":
                        losses += 1
                        r_sum += -1
                    else:
                        exp += 1              # expired ≈ 0 R (closed at window end)
                total = wins + losses + exp
                resolved = wins + losses
                combos.append({
                    "stop_mult": sm, "target_mult": tm, "min_conf": mc,
                    "trades": total, "resolved": resolved,
                    "wins": wins, "losses": losses, "expired": exp,
                    "win_rate": round(wins / resolved * 100, 1) if resolved else None,
                    "expectancy_R": round(r_sum / total, 3) if total else None,
                })
    combos.sort(key=lambda c: (c["expectancy_R"] is not None, c["expectancy_R"] or -9), reverse=True)
    return {"bars": n, "signals": len(signals), "combos": combos}


def main():
    payload = json.load(sys.stdin)
    p = payload.get("params", {})
    result = run(
        payload["candles"],
        p.get("stop_mults", [1.0, 1.5, 2.0]),
        p.get("target_mults", [1.5, 2.0, 3.0]),
        p.get("min_confs", [0, 4, 5]),
        p.get("bars_valid", 8),
        p.get("warmup", 50),
    )
    result["symbol"] = payload.get("symbol")
    result["timeframe"] = payload.get("timeframe")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
