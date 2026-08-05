"""LLM signal engine — an LLM reads the market state and calls the direction.

THE ONE DESIGN RULE THAT MATTERS
--------------------------------
The model decides DIRECTION and CONVICTION. Python computes every PRICE.

Language models are fluent with numbers and wrong about them. Ask one for an
entry, a stop and a target and it will produce three plausible-looking figures
that do not correspond to the chart, are not a fixed distance apart, and cannot
be reproduced. Those numbers are what a person would actually place an order
with, so they are exactly the numbers that must not be invented.

So the model gets a compact, factual summary of the market and returns only:
    side, confidence, reason, key_factors
and this module derives entry/stop/target from the live close and ATR, the same
arithmetic the rules engine uses. A hallucinated price is therefore impossible
by construction rather than by careful prompting.

Failure is explicit. If the API errors, times out, or returns something that is
not the expected shape, this raises. It never falls back to a guess — a
fabricated signal is worse than no signal, because it looks identical to a real
one.
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

import pandas as pd

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
DEFAULT_MODEL = os.environ.get("TIYAA_LLM_MODEL", "llama-3.3-70b-versatile")
TIMEOUT_S = 45

# Same ATR multiples the rules engine uses, so the two engines are comparable.
STOP_ATR = 1.0
TARGET_ATR = 2.0

SYSTEM = """You are a technical analyst. You are given a factual summary of one \
instrument's recent price action and indicators.

Reply with ONLY a JSON object, no prose around it:
{"side":"BUY"|"SELL"|"HOLD","confidence":0-100,"reason":"one sentence", \
"key_factors":["short phrase","short phrase"]}

Rules:
- Do NOT output prices, entries, stops or targets. They are computed elsewhere.
- HOLD is a valid and often correct answer. Use it when the evidence conflicts.
- confidence is your conviction in the DIRECTION, not a probability of profit.
- Base the call only on the data given. Do not invent news, events or context.
- reason must cite specific values from the summary."""


def _load_key() -> str:
    key = os.environ.get("GROQ_API_KEY")
    if key:
        return key
    # Fall back to backend/.env so the engine works when run directly as well as
    # under the server.
    env_path = os.path.join(os.path.dirname(__file__), "..", "backend", ".env")
    try:
        with open(env_path) as fh:
            for line in fh:
                if line.strip().startswith("GROQ_API_KEY="):
                    return line.split("=", 1)[1].strip().strip("\"'")
    except OSError:
        pass
    raise RuntimeError("GROQ_API_KEY not set (env or backend/.env)")


def _f(x, nd=2):
    """Round for the prompt. None stays None so the model sees a real gap
    rather than a zero it will read as a meaningful value."""
    return None if x is None or pd.isna(x) else round(float(x), nd)


def build_summary(df: pd.DataFrame, symbol: str, timeframe: str) -> dict:
    """A compact, factual snapshot. Sending 200 raw candles would cost more and
    read worse — the model does not need the series, it needs the state."""
    last = df.iloc[-1]
    close = float(last["close"])

    def pct_change(n):
        if len(df) <= n:
            return None
        prev = float(df["close"].iloc[-1 - n])
        return round(100 * (close - prev) / prev, 2)

    recent = df.tail(10)
    return {
        "symbol": symbol,
        "timeframe": timeframe,
        "price": round(close, 4),
        "change_pct": {
            "last_6_bars": pct_change(6),
            "last_24_bars": pct_change(24),
            "last_72_bars": pct_change(72),
        },
        "indicators": {
            "rsi_14": _f(last.get("rsi")),
            "macd": _f(last.get("macd"), 4),
            "macd_signal": _f(last.get("macd_signal"), 4),
            "macd_histogram": _f((last.get("macd") or 0) - (last.get("macd_signal") or 0), 4),
            "sma_20": _f(last.get("sma_20")),
            "sma_50": _f(last.get("sma_50")),
            "price_vs_sma20_pct": _f(100 * (close - last["sma_20"]) / last["sma_20"])
                if last.get("sma_20") else None,
            "bollinger_upper": _f(last.get("bb_upper")),
            "bollinger_lower": _f(last.get("bb_lower")),
            "atr_14": _f(last.get("atr"), 4),
            "atr_pct_of_price": _f(100 * last["atr"] / close, 3) if last.get("atr") else None,
        },
        "recent_bars": [
            {"open": _f(r["open"]), "high": _f(r["high"]),
             "low": _f(r["low"]), "close": _f(r["close"])}
            for _, r in recent.iterrows()
        ],
    }


def _call_groq(summary: dict, model: str) -> dict:
    body = json.dumps({
        "model": model,
        "temperature": 0.2,          # low, but not 0 — 0 gives no useful diversity here
        "max_tokens": 400,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": json.dumps(summary)},
        ],
    }).encode()

    req = urllib.request.Request(
        GROQ_URL, data=body,
        headers={"Authorization": f"Bearer {_load_key()}",
                 "Content-Type": "application/json",
                 # Cloudflare in front of Groq rejects the default
                 # "Python-urllib/3.x" agent with a 403/1010.
                 "User-Agent": "tiyaa-signal/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            payload = json.load(resp)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Groq HTTP {e.code}: {e.read()[:200].decode(errors='replace')}") from e
    except Exception as e:
        raise RuntimeError(f"Groq request failed: {e}") from e

    try:
        text = payload["choices"][0]["message"]["content"]
    except (KeyError, IndexError) as e:
        raise RuntimeError(f"unexpected Groq response shape: {str(payload)[:200]}") from e

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # json_object mode should prevent this, but a stray fence is cheap to survive.
        m = re.search(r"\{.*\}", text, re.S)
        if not m:
            raise RuntimeError(f"model did not return JSON: {text[:200]}")
        return json.loads(m.group(0))


def analyse(df: pd.DataFrame, symbol: str, timeframe: str, model: str = None) -> dict:
    """Returns the same shape as the rules engine, so callers are interchangeable."""
    model = model or DEFAULT_MODEL
    summary = build_summary(df, symbol, timeframe)
    raw = _call_groq(summary, model)

    side = str(raw.get("side", "")).upper().strip()
    if side not in ("BUY", "SELL", "HOLD"):
        raise RuntimeError(f"model returned an invalid side: {raw.get('side')!r}")

    try:
        conf = float(raw.get("confidence", 0))
    except (TypeError, ValueError):
        conf = 0.0
    conf = max(0.0, min(100.0, conf))

    close = float(df["close"].iloc[-1])
    atr = df["atr"].iloc[-1]
    atr = None if pd.isna(atr) else float(atr)

    result = {
        "signal": side,
        "confidence": round(conf, 1),
        "reason": str(raw.get("reason", ""))[:400],
        "key_factors": [str(f)[:80] for f in (raw.get("key_factors") or [])][:6],
        "model_version": f"llm:{model}",
        "engine": "llm",
        "entry_price": round(close, 6),
    }

    # PRICES ARE COMPUTED HERE, NEVER READ FROM THE MODEL.
    if side in ("BUY", "SELL") and atr and atr > 0:
        stop = close - STOP_ATR * atr if side == "BUY" else close + STOP_ATR * atr
        target = close + TARGET_ATR * atr if side == "BUY" else close - TARGET_ATR * atr
        result.update({
            "stop_loss": round(stop, 6),
            "target_price": round(target, 6),
            "risk_reward_ratio": round(TARGET_ATR / STOP_ATR, 2),
            "atr": round(atr, 6),
        })
    else:
        result.update({"stop_loss": None, "target_price": None,
                       "risk_reward_ratio": None, "atr": round(atr, 6) if atr else None})

    return result
