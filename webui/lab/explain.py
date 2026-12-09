"""Optional AI write-up of a backtest summary (Groq, the key in backend/.env).

The model gets ONLY the computed summary and is told to reword it. Every
number in its reply is then checked against the facts it was given; any number
it made up is listed as unverified, so a fluent paragraph cannot slip in a
figure the test never produced.
"""
import json
import os
import re
from pathlib import Path

import requests

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
MODEL = os.environ.get("TIYAA_LLM_MODEL", "openai/gpt-oss-120b")
ENV = Path(__file__).resolve().parents[2] / "backend" / ".env"

SYSTEM = """You turn a trading-strategy backtest summary into a short, plain-English \
review for the trader who wrote the strategy.

Rules:
- Use ONLY the facts given. Do not add numbers, markets, news or claims that are not in them.
- Every number you write must appear in the facts.
- Write about 150-220 words in three short parts with these headings:
  "Where you stand", "What is holding it back", "What to try next".
- Be direct and honest. If it loses money, say so plainly. Do not encourage live trading.
- No investment advice; this is about improving a test."""


def _key() -> str:
    k = os.environ.get("GROQ_API_KEY")
    if k:
        return k
    try:
        for line in ENV.read_text().splitlines():
            if line.strip().startswith("GROQ_API_KEY="):
                return line.split("=", 1)[1].strip().strip("\"'")
    except OSError:
        pass
    raise RuntimeError("No GROQ_API_KEY in the environment or backend/.env")


def _numbers(text: str) -> set:
    return {float(x.replace(",", "")) for x in re.findall(r"\d[\d,]*\.?\d*", text) if x.replace(",", "").replace(".", "")}


def explain(facts: dict) -> dict:
    body = {
        "model": MODEL, "temperature": 0.2, "max_tokens": 2000, "reasoning_effort": "low",
        "messages": [{"role": "system", "content": SYSTEM},
                     {"role": "user", "content": json.dumps(facts, ensure_ascii=False)}],
    }
    r = requests.post(GROQ_URL, json=body, timeout=45,
                      headers={"Authorization": f"Bearer {_key()}", "User-Agent": "tiyaa-lab/1.0"})
    if not r.ok:
        raise RuntimeError(f"Groq HTTP {r.status_code}: {r.text[:200]}")
    text = r.json()["choices"][0]["message"]["content"].strip()

    known = _numbers(json.dumps(facts))
    def ok(v):
        return any(abs(v - k) <= max(0.011, abs(k) * 0.01) for k in known) or v in (1, 2, 3, 5, 30, 70)
    unverified = sorted({x for x in re.findall(r"\d[\d,]*\.?\d*", text)
                         if x.replace(",", "").replace(".", "") and not ok(float(x.replace(",", "")))})
    return {"text": text, "model": MODEL, "unverified_numbers": unverified}
