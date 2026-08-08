#!/usr/bin/env python3
"""Signal dispatcher.

Reads a JSON payload from stdin:
    {"symbol": str, "timeframe": str, "engine": "ict"|"crt"|"rules"|"llm", "data": [OHLCV...]}
Each OHLCV item: {time: epoch_ms, open, high, low, close, volume}
Writes the signal result as JSON to stdout.

ENGINES
    ict (default)  ICT 2022 model: liquidity sweep -> displacement/MSS -> FVG
                   entry -> opposing liquidity pool. Structural levels, so R:R
                   varies per setup and carries information.
    crt            Candle Range Theory + Turtle-Body sweep filter. Best net
                   result measured here (+0.095R at 4h entries / 1D range).
    rules          Weighted indicator votes. Restored on request; measured
                   worst of the four, kept as a comparison baseline.
    llm            An LLM calls the direction; Python computes every price.

The indicator-vote "rules" engine and the CRT+TBS engine were both removed
after measurement — see TRADING-CHECKLIST.md. Both are recoverable from git.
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


DEFAULT_ENGINE = "ict"
ENGINES = ("ict", "crt", "rules", "llm")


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
        elif engine == "ict":
            import ict_signal
            # ICT reads raw OHLC and computes its own ATR — no indicators needed.
            result = ict_signal.analyse(df, symbol, timeframe)
        elif engine == "crt":
            # Candle Range Theory + Turtle-Body sweep filter. Restored on
            # request. Its best configuration (4h entries / 1D range) is the
            # highest net result measured in this project at +0.095R.
            import crt_signal
            result = crt_signal.analyse(df, symbol, timeframe)
        elif engine == "rules":
            # Restored on request. Measured worse than both other engines — see
            # its module docstring — and deliberately NOT the default.
            import rules_signal
            result = rules_signal.analyse(df, symbol, timeframe,
                                          htf_bias=payload.get("htf_bias"))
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
