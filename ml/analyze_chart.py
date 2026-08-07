#!/usr/bin/env python3
"""Signal dispatcher.

Reads a JSON payload from stdin:
    {"symbol": str, "timeframe": str, "engine": "crt"|"llm", "data": [OHLCV...]}
Each OHLCV item: {time: epoch_ms, open, high, low, close, volume}
Writes the signal result as JSON to stdout.

ENGINES
    crt (default)  Candle Range Theory + Turtle-Body sweep filter. Structural
                   levels, so R:R varies per setup and carries information.
    llm            An LLM calls the direction; Python computes every price.

The indicator-vote "rules" engine was REMOVED on 8 Aug 2026. It was measured
across 18 instrument x timeframe pairs (~13,500 signals) and every single one was
negative after cost, and across 1,306 resolved live signals it returned +0.044R
with a confidence interval crossing zero. CRT selects entries at roughly double
its win rate (44% vs 22%) and has a configuration that measures positive
(4h entries / 1D range: +0.095R, +0.243R out-of-sample). Keeping a
measured-losing engine as the default was the likeliest way for this app to
lose money. It is recoverable from git tag pre-rebuild-20260805-110644.
"""
import json
import sys
from datetime import datetime, timezone

import pandas as pd

import indicators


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


DEFAULT_ENGINE = "crt"
ENGINES = ("crt", "llm")


def main():
    try:
        payload = json.load(sys.stdin)
        symbol = payload.get("symbol", "UNKNOWN")
        timeframe = payload.get("timeframe", "1h")
        data = payload.get("data", [])
        engine = (payload.get("engine") or DEFAULT_ENGINE).strip().lower()

        # An unknown engine name is an error, not a silent fallback. A request
        # that quietly runs a different engine than it asked for is the same
        # class of bug as a timeframe that silently returns different bars.
        if engine not in ENGINES:
            raise ValueError(f"unknown engine '{engine}' — supported: {', '.join(ENGINES)}")

        df = build_dataframe(data)
        if len(df) < 20:
            result = {"signal": "HOLD", "confidence": 0,
                      "reason": "Insufficient data (<20 candles)"}
        elif engine == "crt":
            import crt_signal
            # CRT reads raw OHLC only — no indicators needed.
            result = crt_signal.analyse(df, symbol, timeframe)
        else:
            import llm_signal
            # Deliberately NOT wrapped in a fallback. If the model is unreachable
            # the caller must see an error, not another engine's answer wearing
            # the LLM label.
            result = llm_signal.analyse(indicators.add_all(df), symbol, timeframe,
                                        model=payload.get("model"))

        result.update({
            "symbol": symbol,
            "timeframe": timeframe,
            "candles_analyzed": len(df),
            "timestamp": datetime.now(timezone.utc).isoformat(),
            # The engine stamps its own name; this must not overwrite it or the
            # stored record would misreport which engine produced the signal.
            "model_version": result.get("model_version") or engine,
            "engine": result.get("engine") or engine,
        })
        print(json.dumps(result))
    except Exception as e:
        print(json.dumps({
            "signal": "ERROR",
            "confidence": 0,
            "reason": f"Processing error: {e}",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }))
        sys.exit(1)


if __name__ == "__main__":
    main()
