"""Log sentiment snapshots and score them against what price did next.

Two questions, answered from your own history rather than assumed:
    1. When the lean said bullish or bearish, did price move that way over the
       next 60 minutes (or to the session close, if sooner)? Each reading is
       scored the same way, so you can see which ones carry information.
    2. Did the day's actual high and low stay inside the expected range?

A snapshot is logged at most every 15 minutes per instrument: when you open the
page, and by a background thread for NIFTY and BANKNIFTY (and anything viewed
in the last two hours) while their market is open. Log: sentiment/log.jsonl
(git-ignored).
"""
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

from lab import TIYAA_URL
from . import plan as plan_mod, service

HERE = Path(__file__).resolve().parent
LOG = HERE / "log.jsonl"
EVERY_MS = 15 * 60_000
HORIZON_MS = 60 * 60_000
WATCH = ["NIFTY", "BANKNIFTY"]
IST = service.IST
_lock = threading.Lock()
_viewed: dict = {}          # symbol -> last time a page asked for it
_cache: dict = {}


def _records():
    if not LOG.exists():
        return []
    out = []
    for line in LOG.read_text().splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def market_open(snap_or_symbol) -> bool:
    """Is this instrument's market open now? NSE and MCX holidays are read from the data
    (service.traded_today)."""
    s = snap_or_symbol if isinstance(snap_or_symbol, dict) else None
    now = datetime.now(IST)
    if s and s.get("indian"):
        return service.nse_session_state(now) == "open"
    if s and s.get("mcx"):
        m = now.hour * 60 + now.minute
        return now.weekday() < 5 and 9 * 60 <= m < 23 * 60 + 30 and service.traded_today("mcx", now)
    if s and weekend_market(s.get("resolved")):
        # Forex, spot gold and US futures: Sunday 22:00 to Friday 22:00 UTC. (PAX Gold,
        # read for XAUUSD, trades through the weekend; spot gold does not.)
        u = datetime.now(timezone.utc)
        h = u.weekday() * 24 + u.hour          # hours since Monday 00:00 UTC
        return not (4 * 24 + 22 <= h < 6 * 24 + 22)
    return True


def weekend_market(resolved) -> bool:
    """Instruments that close at the weekend although their feed may not (crypto stays 24/7)."""
    r = str(resolved or "")
    return r == "PAXGUSDT" or r.endswith("=X") or r.endswith("=F")


def record(snap: dict, force: bool = False) -> bool:
    """Append a compact snapshot, at most one per instrument per 15 minutes, market hours only."""
    if not market_open(snap):
        return False
    sym, key = snap["symbol"], snap.get("key") or snap["symbol"]
    with _lock:
        last = next((r for r in reversed(_records()) if r.get("key", r["symbol"]) == key), None)
        if last and not force and snap["at"] - last["at"] < EVERY_MS:
            return False
        exp = (snap.get("range") or {}).get("expected") or {}
        tz = IST if (snap.get("indian") or snap.get("mcx")) else timezone.utc
        line = {"at": snap["at"], "symbol": sym, "key": key, "spot": snap["spot"], "lean": snap["lean"],
                "counts": snap["counts"], "dirs": {r["key"]: r["direction"] for r in snap["readings"]},
                "exp_low": exp.get("low"), "exp_high": exp.get("high"), "exp_source": exp.get("source"),
                "date": datetime.fromtimestamp(snap["at"] / 1000, tz).date().isoformat(),
                "indian": snap.get("indian"), "mcx": snap.get("mcx")}
        with LOG.open("a") as f:
            f.write(json.dumps(line) + "\n")
    # The lean turned into a trade call: logged and scored, but not shown as a
    # call until it has a record (see plan.py).
    try:
        c = plan_mod.sentiment_call(snap)
        if c["call"] != "hold":
            plan_mod.log(snap, c["plan"], "sentiment")
    except Exception as e:
        print(f"[sentiment] call for {sym}: {e.__class__.__name__}: {e}", flush=True)
    return True


def _candles(symbol, tf, limit):
    key = (symbol, tf)
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    r = requests.get(f"{TIYAA_URL}/api/v1/market-data/{requests.utils.quote(symbol)}",
                     params={"timeframe": tf, "limit": limit}, timeout=120)
    data = (r.json().get("data") or []) if r.ok else []
    _cache[key] = (time.time(), data)
    return data


def _session_close_ms(rec):
    d = datetime.fromisoformat(rec["date"])
    if rec.get("indian"):
        return int(datetime(d.year, d.month, d.day, 15, 30, tzinfo=IST).timestamp() * 1000)
    if rec.get("mcx"):
        return int(datetime(d.year, d.month, d.day, 23, 30, tzinfo=IST).timestamp() * 1000)
    return None


def _hit(direction, move):
    return (direction == service.BULL and move > 0) or (direction == service.BEAR and move < 0)


def stats(symbol: str, key: str | None = None) -> dict:
    """Scored snapshots for the instrument `key` (all its names); candles read via `symbol`."""
    symbol = symbol.upper()
    key = (key or symbol).upper()
    recs = [r for r in _records() if r.get("key", r["symbol"]) == key]
    out = {"symbol": symbol, "snapshots": len(recs), "since": recs[0]["at"] if recs else None,
           "lean": {"n": 0, "hits": 0}, "readings": {}, "range": {"n": 0, "inside": 0}, "pending": 0}
    if not recs:
        return out
    bars = _candles(symbol, "5m", 1000)
    now = int(time.time() * 1000)
    done = [b for b in bars if b["time"] + 5 * 60_000 <= now]
    for rec in recs:
        target = rec["at"] + HORIZON_MS
        close = _session_close_ms(rec)
        if close:
            target = min(target, close)
        after = [b for b in done if b["time"] + 5 * 60_000 >= target]
        if not after or not done or done[-1]["time"] + 5 * 60_000 < target:
            out["pending"] += 1
            continue
        px = after[0]["close"]
        move = px - rec["spot"]
        if abs(move) < 1e-12:
            continue
        if rec["lean"] in (service.BULL, service.BEAR):
            out["lean"]["n"] += 1
            out["lean"]["hits"] += _hit(rec["lean"], move)
        for k, d in rec["dirs"].items():
            if d in (service.BULL, service.BEAR):
                x = out["readings"].setdefault(k, {"n": 0, "hits": 0})
                x["n"] += 1
                x["hits"] += _hit(d, move)

    # Expected range: the first snapshot of each finished day.
    daily = _candles(symbol, "1d", 120)
    by_day = {}
    for b in daily:
        tz = IST if (recs[0].get("indian") or recs[0].get("mcx")) else timezone.utc
        by_day[datetime.fromtimestamp(b["time"] / 1000, tz).date().isoformat()] = b
    today = datetime.now(IST if (recs[0].get("indian") or recs[0].get("mcx")) else timezone.utc).date().isoformat()
    seen = set()
    for rec in recs:
        if rec["date"] in seen or rec.get("exp_low") is None:
            continue
        seen.add(rec["date"])
        b = by_day.get(rec["date"])
        if not b or (rec["date"] == today and market_open(rec)):
            continue
        out["range"]["n"] += 1
        out["range"]["inside"] += int(b["low"] >= rec["exp_low"] and b["high"] <= rec["exp_high"])

    for x in [out["lean"], out["range"], *out["readings"].values()]:
        n = x["n"]
        good = x.get("hits", x.get("inside", 0))
        x["pct"] = round(good / n * 100, 1) if n else None
    return out


def viewed(symbol: str):
    _viewed[symbol.upper()] = time.time()


_built: dict = {}


def _loop():
    while True:
        try:
            recent = [s for s, t in list(_viewed.items()) if time.time() - t < 2 * 3600]
            for sym in dict.fromkeys(WATCH + recent):
                if sym in WATCH and service.nse_session_state() != "open":
                    continue
                if time.time() - _built.get(sym, 0) < EVERY_MS / 1000 - 30:
                    continue
                _built[sym] = time.time()
                try:
                    snap = service.build(sym)
                    record(snap)
                except Exception as e:      # one instrument failing must not stop the others
                    print(f"[sentiment] {sym}: {e.__class__.__name__}: {e}", flush=True)
        except Exception as e:
            print(f"[sentiment] loop: {e}", flush=True)
        time.sleep(5 * 60)


def start_background():
    threading.Thread(target=_loop, name="sentiment-logger", daemon=True).start()
