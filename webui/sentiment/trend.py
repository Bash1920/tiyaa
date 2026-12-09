"""Trend map: each timeframe's direction and range, with how often that direction held.

Definitions (fixed, no judgement):
    Up        last completed close > 20-bar SMA > 50-bar SMA, and the 20-bar SMA is
              higher than 5 bars ago
    Down      the mirror image
    Sideways  anything else
    Strength  (close - SMA20) / ATR14, in ATRs
    Range     the last completed bar's high and low (yesterday for daily, last week
              for weekly) and the typical range, ATR14
    Position  where the live price sits in that range, 0-100% (outside: below / above)
    Held      on the history loaded, how often a bar with this direction was followed
              by a next bar closing the same way (Up -> higher close). It describes
              persistence, not a forecast; 50% is a coin flip.

Only completed bars are read for direction; the bar still forming is left out.
"""
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd

from lab import data as labdata
from . import service

TFS = [("15m", "15m", 1500), ("1h", "1h", 1500), ("4h", "4h", 1000), ("1d", "1d", 1000)]
NAMES = {"15m": "15 min", "1h": "1 hour", "4h": "4 hour", "1d": "Daily", "1w": "Weekly"}
WATCH = ["NIFTY", "BANKNIFTY", "BTCUSD", "XAUUSD", "EURUSD", "CRUDEOIL"]
CACHE_S = 120
_cache, _lock = {}, threading.Lock()


def _session(symbol):
    """(tz, daily close as (h, m)) used to tell a finished daily bar from today's."""
    kind, feed = labdata.classify(symbol)
    s = symbol.upper().split(":")[-1]
    if kind == "backend" and (s.rstrip("1!") in labdata.MCX or s.endswith(".MCX") or symbol.upper().startswith("MCX:")):
        return service.IST, (23, 30), "mcx"
    if kind == "backend" or feed.endswith((".NS", ".BO")) or feed.startswith("^NSE") or feed == "^BSESN":
        return service.IST, (15, 30), "nse"
    return timezone.utc, (24, 0), "24h"


def _completed(df, tf, symbol, now):
    """Drop the bar still forming."""
    if not len(df):
        return df
    last = df.index[-1]
    if tf == "1d":
        tz, (h, m), _ = _session(symbol)
        day = last.tz_convert(tz).normalize()
        end = day + timedelta(hours=h, minutes=m)
    else:
        end = last + pd.Timedelta(tf.replace("m", "min"))
    return df.iloc[:-1] if end > now else df


def _weekly(d1, symbol, now):
    """Completed weeks only. Weeks end Friday for NSE and MCX, Sunday for 24h markets."""
    tz, _, kind = _session(symbol)
    loc = d1.tz_convert(tz)
    w = loc.resample("W-SUN" if kind == "24h" else "W-FRI", label="right", closed="right").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna()
    today = now.astimezone(tz).date()
    return w[[d.date() < today for d in w.index]]


def _with_today(d1, m15, symbol):
    """The backend's daily NSE/MCX feed can lag a session; build the missing day from 15m bars."""
    tz, _, kind = _session(symbol)
    if kind == "24h" or not len(m15) or not len(d1):
        return d1
    last_day = d1.index[-1].tz_convert(tz).date()
    loc = m15.tz_convert(tz)
    extra = []
    for day, g in loc.groupby(loc.index.date):
        if day > last_day:
            extra.append(pd.DataFrame({"open": [g["open"].iloc[0]], "high": [g["high"].max()], "low": [g["low"].min()],
                                       "close": [g["close"].iloc[-1]], "volume": [g["volume"].sum()]},
                                      index=[pd.Timestamp(day, tz=tz).tz_convert("UTC")]))
    return pd.concat([d1] + extra) if extra else d1


def _load(symbol, tf, bars):
    """lab.data.load, but accepting short histories (MCX daily has about 80 bars)."""
    try:
        return labdata.load(symbol, tf, bars)[0]
    except ValueError as e:
        if not str(e).startswith("only"):
            raise
        kind, feed = labdata.classify(symbol)
        return labdata._backend(symbol, tf, bars)[0] if kind == "backend" else \
            labdata._binance(feed, tf, bars) if kind == "binance" else labdata._yahoo(feed, tf, bars)


def _atr(df, n=14):
    h, l, c = df["high"], df["low"], df["close"]
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    return tr.rolling(n).mean()


def _directions(df):
    c = df["close"]
    s20, s50 = c.rolling(20).mean(), c.rolling(50).mean()
    up = (c > s20) & (s20 > s50) & (s20 > s20.shift(5))
    dn = (c < s20) & (s20 < s50) & (s20 < s20.shift(5))
    d = pd.Series(np.where(up, "up", np.where(dn, "down", "sideways")), index=df.index)
    d[s50.isna()] = "n/a"
    return d, s20


def _held(df, dirs):
    nxt = df["close"].shift(-1) - df["close"]
    out = {}
    for k, sign in (("up", 1), ("down", -1)):
        m = (dirs == k) & nxt.notna()
        n = int(m.sum())
        hits = int(((nxt[m] * sign) > 0).sum())
        out[k] = {"n": n, "hits": hits, "pct": round(hits / n * 100, 1) if n else None}
    return out


def _row(tf, df, price):
    if len(df) < 60:
        return {"tf": tf, "name": NAMES[tf], "direction": "n/a", "note": f"only {len(df)} completed bars"}
    dirs, s20 = _directions(df)
    atr = _atr(df)
    last = df.iloc[-1]
    a = float(atr.iloc[-1])
    lo, hi = float(last["low"]), float(last["high"])
    pos = None if hi <= lo else (price - lo) / (hi - lo) * 100
    held = _held(df, dirs)
    d = dirs.iloc[-1]
    return {
        "tf": tf, "name": NAMES[tf], "direction": d,
        "strength": round((float(last["close"]) - float(s20.iloc[-1])) / a, 2) if a else None,
        "bar_time": int(df.index[-1].timestamp() * 1000),
        "close": float(last["close"]), "sma20": float(s20.iloc[-1]),
        "range": {"low": lo, "high": hi, "atr": a, "atr_pct": a / float(last["close"]) * 100},
        "position": None if pos is None else round(pos, 1),
        "where": None if pos is None else "above" if pos > 100 else "below" if pos < 0 else
        "top" if pos >= 75 else "bottom" if pos <= 25 else "middle",
        "held": held.get(d), "held_all": held, "bars": len(df),
    }


def _summary(rows):
    by = {r["tf"]: r["direction"] for r in rows}
    hi = [by.get("1d"), by.get("1w")]
    intra = [by.get("15m"), by.get("1h")]
    word = lambda xs: xs[0] if xs[0] == xs[1] and xs[0] not in (None, "n/a") else "mixed"
    H, I, M = word(hi), word(intra), by.get("4h", "n/a")
    ups = sum(1 for r in rows if r["direction"] == "up")
    dns = sum(1 for r in rows if r["direction"] == "down")
    if H in ("up", "down") and I == H and M == H:
        text = f"All timeframes {H}."
    else:
        text = f"Higher timeframes (daily, weekly): {H}. 4 hour: {M}. Intraday (15 min, 1 hour): {I}."
    return {"text": text, "up": ups, "down": dns, "sideways": len(rows) - ups - dns, "of": len(rows),
            "higher": H, "intraday": I, "h4": M}


def _levels(symbol, d1, m15, now):
    tz, _, kind = _session(symbol)
    out = {}
    if len(d1) >= 2:
        p = d1.iloc[-1]
        day = d1.index[-1].tz_convert(tz).date()
        out["prev_day"] = {"high": float(p["high"]), "low": float(p["low"]), "close": float(p["close"]),
                           "date": day.isoformat()}
        # the close to measure today's change from: if today's session is already complete, the day before
        out["ref_close"] = float(d1["close"].iloc[-2] if day >= now.astimezone(tz).date() else p["close"])
    w = _weekly(d1, symbol, now) if len(d1) else d1
    if len(w):
        p = w.iloc[-1]
        out["prev_week"] = {"high": float(p["high"]), "low": float(p["low"]), "close": float(p["close"]),
                            "ending": w.index[-1].date().isoformat()}
    if kind == "nse" and len(m15):
        loc = m15.index.tz_convert(tz)
        today = now.astimezone(tz).date()
        first = m15[(loc.date == today) & (loc.hour == 9) & (loc.minute == 15)]
        if len(first) and now.astimezone(tz) >= datetime.combine(today, datetime.min.time(), tz) + timedelta(hours=9, minutes=30):
            out["opening_range"] = {"high": float(first["high"].iloc[0]), "low": float(first["low"].iloc[0])}
    return out


def build(symbol: str) -> dict:
    symbol = symbol.strip().upper()
    with _lock:
        hit = _cache.get(symbol)
    if hit and time.time() - hit[0] < CACHE_S:
        return hit[1]
    now = datetime.now(timezone.utc)
    frames, errors = {}, {}

    def fetch(spec):
        tf, ltf, bars = spec
        try:
            return tf, _load(symbol, ltf, bars)
        except Exception as e:
            return tf, e

    with ThreadPoolExecutor(4) as ex:
        for tf, df in ex.map(fetch, TFS):
            if isinstance(df, Exception):
                errors[tf] = str(df)[:160]
            else:
                frames[tf] = df
    if not frames:
        raise ValueError(next(iter(errors.values()), f"no data for {symbol}"))
    live = frames.get("15m") if "15m" in frames else next(iter(frames.values()))
    price = float(live["close"].iloc[-1])
    rows = []
    if "1d" in frames and "15m" in frames:
        frames["1d"] = _with_today(frames["1d"], frames["15m"], symbol)
    done = {tf: _completed(df, tf, symbol, now) for tf, df in frames.items()}
    for tf, _, _ in TFS:
        if tf in done:
            rows.append(_row(tf, done[tf], price))
        else:
            rows.append({"tf": tf, "name": NAMES[tf], "direction": "n/a", "note": errors.get(tf, "unavailable")})
    if "1d" in done:
        rows.append(_row("1w", _weekly(done["1d"], symbol, now), price))
    tz, _, kind = _session(symbol)
    out = {"symbol": symbol, "key": symbol, "price": price, "price_time": int(live.index[-1].timestamp() * 1000),
           "market": kind, "rows": rows, "summary": _summary(rows),
           "levels": _levels(symbol, done.get("1d", pd.DataFrame()), frames.get("15m", pd.DataFrame()), now),
           "at": int(time.time() * 1000)}
    with _lock:
        _cache[symbol] = (time.time(), out)
    return out


def watchlist(symbols=None) -> dict:
    symbols = [s.strip().upper() for s in (symbols or WATCH) if s.strip()][:12]

    def one(s):
        try:
            m = build(s)
            d = next((r for r in m["rows"] if r["tf"] == "1d"), {})
            return {"symbol": s, "price": m["price"], "dirs": {r["tf"]: r["direction"] for r in m["rows"]},
                    "summary": m["summary"], "day_position": d.get("position"),
                    "prev_day": m["levels"].get("prev_day"), "ref_close": m["levels"].get("ref_close"),
                    "market": m["market"]}
        except Exception as e:
            return {"symbol": s, "error": str(e)[:160]}

    with ThreadPoolExecutor(4) as ex:
        items = list(ex.map(one, symbols))
    return {"items": items, "at": int(time.time() * 1000)}
