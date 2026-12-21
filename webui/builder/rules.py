"""No-code strategies: a rule list (a "spec") turned into Strategy Lab signals.

A spec is plain data, checked by validate():
  name, description, timeframe (15m | 1h | 4h | 1d)
  long / short: {"on": bool, "all": [condition, ...]}   every condition must hold
  condition: {"left": operand, "op": above|below|crosses_above|crosses_below, "right": operand}
             or {"trend": "up" | "down"}   (daily trend: close > SMA20 > SMA50, SMA20 rising; mirror for down)
  operand: {"k": "close"|"open"|"high"|"low"|"volume"} | {"k": "ema"|"sma", "n": 20}
           | {"k": "rsi", "n": 14} | {"k": "atr", "n": 14} | {"k": "vol_avg", "n": 20}
           | {"k": "pdh"|"pdl"|"pdc"}  (previous UTC day's high / low / close)
           | {"k": "hh"|"ll", "n": 20} (highest high / lowest low of the n bars before this one)
           | {"k": "vwap"} (today's VWAP, from 00:00 UTC) | {"k": "num", "v": 70}
  hours: {"from": "17:30", "to": "00:30"} in IST, or null for all day;  weekdays_only: bool
  one_per_day: bool  (first signal of each UTC day only)
  stop: {"type": "atr", "value": 1.5} (x ATR14) | {"type": "pct", "value": 1.0} (% of price)
  target: {"type": "r", "value": 2.0} (x the risk) | {"type": "none"}
  max_bars: int; flat_daily: bool (exit on the last bar before 00:00 UTC = 05:30 IST)
Signals use only completed bars and completed days: nothing from the future.
"""
import math
import re

import numpy as np
import pandas as pd

from lab import ta

TIMEFRAMES = {"15m": 900, "1h": 3600, "4h": 14400, "1d": 86400}
OPS = ("above", "below", "crosses_above", "crosses_below")
PRICE = ("close", "open", "high", "low", "volume")
WITH_N = ("ema", "sma", "rsi", "atr", "vol_avg", "hh", "ll")
PLAIN = ("pdh", "pdl", "pdc", "vwap")
LABEL = {"close": "Close", "open": "Open", "high": "High", "low": "Low", "volume": "Volume", "ema": "EMA",
         "sma": "SMA", "rsi": "RSI", "atr": "ATR", "vol_avg": "Average volume", "hh": "Highest high",
         "ll": "Lowest low", "pdh": "Previous-day high", "pdl": "Previous-day low", "pdc": "Previous-day close",
         "vwap": "VWAP (day)", "num": "Number"}


# ---------------------------------------------------------------- validation
def _int(v, lo, hi, what):
    try:
        x = int(float(v))
    except (TypeError, ValueError):
        raise ValueError(f"{what} must be a whole number")
    if not lo <= x <= hi:
        raise ValueError(f"{what} must be between {lo} and {hi}")
    return x


def _num(v, lo, hi, what):
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ValueError(f"{what} must be a number")
    if not math.isfinite(x) or not lo <= x <= hi:
        raise ValueError(f"{what} must be between {lo} and {hi}")
    return x


def _operand(o, where):
    if not isinstance(o, dict) or o.get("k") not in PRICE + WITH_N + PLAIN + ("num",):
        raise ValueError(f"{where}: unknown value")
    k = o["k"]
    if k in WITH_N:
        return {"k": k, "n": _int(o.get("n", 14), 1, 500, f"{where}: {LABEL[k]} length")}
    if k == "num":
        return {"k": k, "v": _num(o.get("v"), -1e9, 1e9, f"{where}: number")}
    return {"k": k}


def _hm(s, what):
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", str(s or ""))
    if not m or int(m[1]) > 23 or int(m[2]) > 59:
        raise ValueError(f"{what} must be a time like 17:30")
    return f"{int(m[1]):02d}:{m[2]}"


def validate(spec: dict) -> dict:
    if not isinstance(spec, dict):
        raise ValueError("spec must be an object")
    name = str(spec.get("name") or "").strip()
    if not 2 <= len(name) <= 60:
        raise ValueError("give the strategy a name (2-60 characters)")
    tf = spec.get("timeframe", "1h")
    if tf not in TIMEFRAMES:
        raise ValueError("timeframe must be 15m, 1h, 4h or 1d")
    out = {"name": name, "description": str(spec.get("description") or "")[:400], "timeframe": tf}
    any_side = False
    for side in ("long", "short"):
        s = spec.get(side) or {}
        conds = []
        if s.get("on"):
            for i, c in enumerate(s.get("all") or []):
                where = f"{side} rule {i + 1}"
                if "trend" in c:
                    if c["trend"] not in ("up", "down"):
                        raise ValueError(f"{where}: trend must be up or down")
                    conds.append({"trend": c["trend"]})
                    continue
                if c.get("op") not in OPS:
                    raise ValueError(f"{where}: choose above, below, crosses above or crosses below")
                conds.append({"left": _operand(c.get("left"), where), "op": c["op"],
                              "right": _operand(c.get("right"), where)})
            if not conds:
                raise ValueError(f"{side}: add at least one rule, or switch {side} off")
            any_side = True
        out[side] = {"on": bool(s.get("on")), "all": conds}
    if not any_side:
        raise ValueError("switch on long, short or both")
    h = spec.get("hours")
    out["hours"] = {"from": _hm(h.get("from"), "hours from"), "to": _hm(h.get("to"), "hours to")} if h else None
    out["weekdays_only"] = bool(spec.get("weekdays_only"))
    out["one_per_day"] = bool(spec.get("one_per_day"))
    st = spec.get("stop") or {}
    if st.get("type") == "atr":
        out["stop"] = {"type": "atr", "value": _num(st.get("value"), 0.1, 20, "stop (x ATR)")}
    elif st.get("type") == "pct":
        out["stop"] = {"type": "pct", "value": _num(st.get("value"), 0.05, 50, "stop (%)")}
    else:
        raise ValueError("a stop-loss is required: ATR multiple or percent")
    tg = spec.get("target") or {}
    out["target"] = ({"type": "r", "value": _num(tg.get("value"), 0.2, 20, "target (x risk)")}
                     if tg.get("type") == "r" else {"type": "none"})
    out["max_bars"] = _int(spec.get("max_bars", 24), 1, 2000, "max bars in a trade")
    out["flat_daily"] = bool(spec.get("flat_daily"))
    return out


def describe(spec: dict) -> str:
    def op(o):
        k = o["k"]
        return f"{o['v']:g}" if k == "num" else f"{LABEL[k]}({o['n']})" if k in WITH_N else LABEL[k]

    def cond(c):
        return f"daily trend {c['trend']}" if "trend" in c else f"{op(c['left'])} {c['op'].replace('_', ' ')} {op(c['right'])}"

    parts = []
    for side, word in (("long", "Buy"), ("short", "Sell")):
        if spec[side]["on"]:
            parts.append(f"{word} when " + " and ".join(cond(c) for c in spec[side]["all"]))
    st = spec["stop"]
    parts.append(f"stop {st['value']:g}x ATR" if st["type"] == "atr" else f"stop {st['value']:g}%")
    if spec["target"]["type"] == "r":
        parts.append(f"target {spec['target']['value']:g}x risk")
    if spec["hours"]:
        parts.append(f"{spec['hours']['from']}-{spec['hours']['to']} IST")
    if spec["weekdays_only"]:
        parts.append("weekdays")
    if spec["one_per_day"]:
        parts.append("one trade a day")
    if spec["flat_daily"]:
        parts.append("flat by 05:30 IST")
    parts.append(f"{spec['timeframe']} bars")
    return "; ".join(parts) + "."


# ---------------------------------------------------------------- evaluation
def _daily(df):
    d = df.resample("1D").agg({"high": "max", "low": "min", "close": "last"}).dropna()
    s20, s50 = d["close"].rolling(20).mean(), d["close"].rolling(50).mean()
    out = pd.DataFrame({"pdh": d["high"], "pdl": d["low"], "pdc": d["close"],
                        "up": (d["close"] > s20) & (s20 > s50) & (s20 > s20.shift(5)),
                        "down": (d["close"] < s20) & (s20 < s50) & (s20 < s20.shift(5))}).shift(1)
    out = out.reindex(df.index.normalize())
    out.index = df.index
    return out


def _series(df, o, cache):
    k = o["k"]
    key = (k, o.get("n"), o.get("v"))
    if key in cache:
        return cache[key]
    c = df["close"]
    if k in PRICE:
        s = df[k]
    elif k == "num":
        s = pd.Series(o["v"], index=df.index, dtype=float)
    elif k == "ema":
        s = ta.ema(c, o["n"])
    elif k == "sma":
        s = ta.sma(c, o["n"])
    elif k == "rsi":
        s = ta.rsi(c, o["n"])
    elif k == "atr":
        s = ta.atr(df, o["n"])
    elif k == "vol_avg":
        s = df["volume"].rolling(o["n"]).mean()
    elif k == "hh":
        s = df["high"].shift(1).rolling(o["n"]).max()
    elif k == "ll":
        s = df["low"].shift(1).rolling(o["n"]).min()
    elif k in ("pdh", "pdl", "pdc"):
        if "_daily" not in cache:
            cache["_daily"] = _daily(df)
        s = cache["_daily"][k]
    elif k == "vwap":
        tp = (df["high"] + df["low"] + df["close"]) / 3
        day = df.index.normalize()
        s = (tp * df["volume"]).groupby(day).cumsum() / df["volume"].groupby(day).cumsum()
    else:
        raise ValueError(k)
    cache[key] = s
    return s


def _cond(df, c, cache):
    if "trend" in c:
        if "_daily" not in cache:
            cache["_daily"] = _daily(df)
        return cache["_daily"][c["trend"]].fillna(False).astype(bool)
    a, b = _series(df, c["left"], cache), _series(df, c["right"], cache)
    if c["op"] == "above":
        return (a > b).fillna(False)
    if c["op"] == "below":
        return (a < b).fillna(False)
    if c["op"] == "crosses_above":
        return ta.crossed_above(a, b).fillna(False)
    return ta.crossed_below(a, b).fillna(False)


def _in_hours(idx, hours):
    ist = idx + pd.Timedelta(minutes=330)
    m = ist.hour * 60 + ist.minute
    f = int(hours["from"][:2]) * 60 + int(hours["from"][3:])
    t = int(hours["to"][:2]) * 60 + int(hours["to"][3:])
    return (m >= f) & (m <= t) if f <= t else (m >= f) | (m <= t)


def signals(df: pd.DataFrame, p: dict, spec: dict) -> pd.DataFrame:
    cache = {}
    ok = np.ones(len(df), bool)
    if spec.get("hours"):
        ok &= np.asarray(_in_hours(df.index, spec["hours"]))
    if spec.get("weekdays_only"):
        ok &= np.asarray(df.index.dayofweek < 5)
    atr = ta.atr(df)
    ok &= atr.notna().to_numpy()
    sides = np.zeros(len(df), int)
    for side, val in (("long", 1), ("short", -1)):
        if not spec[side]["on"]:
            continue
        m = ok.copy()
        for c in spec[side]["all"]:
            m &= _cond(df, c, cache).to_numpy()
        sides = np.where((sides == 0) & m, val, sides)
    if spec.get("one_per_day"):
        day = df.index.normalize()
        seen, keep = set(), np.zeros(len(df), bool)
        for i in np.flatnonzero(sides != 0):
            if day[i] not in seen:
                seen.add(day[i])
                keep[i] = True
        sides = np.where(keep, sides, 0)
    st = spec["stop"]
    risk = st["value"] * atr if st["type"] == "atr" else df["close"] * st["value"] / 100
    out = pd.DataFrame(index=df.index)
    out["side"] = sides
    out["stop"] = df["close"] - sides * risk
    out["target"] = (df["close"] + sides * risk * spec["target"]["value"]) if spec["target"]["type"] == "r" else np.nan
    if spec.get("flat_daily") and len(df) > 1:
        step = pd.Timedelta(seconds=TIMEFRAMES[spec["timeframe"]])
        out["exit"] = (df.index + step).normalize() != df.index.normalize()
    return out
