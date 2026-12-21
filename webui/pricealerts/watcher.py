"""Tiyaa's own price alerts, on Delta Exchange India's prices, checked against Binance.

Rules: "BTCUSD rises to 46,000" or "falls to 44,000", once or every time.
They trigger on Delta's traded prices, because that is where the trader's
orders fill. Read-only: Tiyaa never places orders.

How the watcher sees every trade
  Every POLL_S seconds it reads Delta's last 50 trades for each watched market
  (public, no key; about 13 seconds of BTC trading) and takes the highest and
  lowest trade since the previous read, so a spike between two reads still
  counts. If the oldest of the 50 is newer than the last trade already seen,
  trades were missed; the gap is then filled from Delta's 1-minute candles,
  and the alert says so.

The cross-check
  When a rule fires, Binance's USDT perpetual for the same coin is read: did
  it also reach the level in the last two minutes? (Measured 21 Dec 2026: the
  two agree to 0.001% on a typical 5m candle, but quick spikes can reach
  further on one than the other.) The alert shows the answer, and is marked
  "check" if Binance stayed more than 0.3% short. Markets with no Binance
  twin (Delta's stock perpetuals) have no cross-check.

Delivery: a macOS notification with a sound, and the Alerts page.
Each alert also carries Tiyaa's trend map at that moment. It describes the
market when the level was reached; it does not predict what follows.
"""
import json
import secrets
import subprocess
import threading
import time
from pathlib import Path

import requests

HERE = Path(__file__).resolve().parent
RULES = HERE / "rules.json"
FIRED = HERE / "fired.jsonl"
DELTA = "https://api.india.delta.exchange"
BINANCE = "https://fapi.binance.com"
POLL_S = 2.0
REARM_PCT = 0.1          # "every time" re-arms once price is back this far on the starting side
MIN_GAP_S = 60           # and at least this long after the last alert
CHECK_PCT = 0.3          # Binance more than this short of the level -> "check"
STALE_S = 60             # no successful read for this long -> feed down
HEADERS = {"User-Agent": "Tiyaa/1.0 (read-only)"}

_lock = threading.Lock()
_rules = None
_feed = {}               # symbol -> {"price", "ts", "ok_at", "error", "last_trade_us"}
_state = {"running": False, "started": None, "error": None}
_products = {"at": 0, "list": []}


# ---------------------------------------------------------------- storage
def _load():
    global _rules
    if _rules is None:
        try:
            _rules = json.loads(RULES.read_text())
        except Exception:
            _rules = []
    return _rules


def _save():
    tmp = RULES.with_suffix(".tmp")
    tmp.write_text(json.dumps(_rules, indent=1))
    tmp.replace(RULES)


def rules():
    with _lock:
        return [dict(r) for r in _load()]


def fired(limit=100):
    if not FIRED.exists():
        return []
    lines = FIRED.read_text().splitlines()[-limit:]
    out = []
    for ln in reversed(lines):
        try:
            out.append(json.loads(ln))
        except ValueError:
            pass
    return out


_flock = threading.Lock()   # the fired-alerts file


def _append_fired(a):
    with _flock, FIRED.open("a") as f:
        f.write(json.dumps(a) + "\n")


def clear_fired():
    with _flock:
        FIRED.unlink(missing_ok=True)


def _update_fired(a):
    with _flock:
        _update_fired_locked(a)


def _update_fired_locked(a):
    """Rewrite one fired alert (its context arrives a moment later)."""
    if not FIRED.exists():
        return
    lines = FIRED.read_text().splitlines()
    for i in range(len(lines) - 1, max(-1, len(lines) - 200), -1):
        try:
            if json.loads(lines[i]).get("id") == a["id"]:
                lines[i] = json.dumps(a)
                break
        except ValueError:
            continue
    tmp = FIRED.with_suffix(".tmp")
    tmp.write_text("\n".join(lines) + "\n")
    tmp.replace(FIRED)


# ---------------------------------------------------------------- Delta and Binance
def _get(url, **params):
    r = requests.get(url, params=params, headers=HEADERS, timeout=8)
    r.raise_for_status()
    return r.json()


def products():
    """Delta's live perpetuals (symbol, name), cached for an hour."""
    if time.time() - _products["at"] > 3600 or not _products["list"]:
        res = _get(f"{DELTA}/v2/products", contract_types="perpetual_futures", states="live")["result"]
        _products.update(at=time.time(), list=sorted(
            ({"symbol": p["symbol"], "name": (p.get("underlying_asset") or {}).get("name") or p.get("description", "")}
             for p in res), key=lambda x: (x["symbol"] not in ("BTCUSD", "ETHUSD", "SOLUSD", "XRPUSD"), x["symbol"])))
    return _products["list"]


def delta_price(symbol):
    r = _get(f"{DELTA}/v2/tickers/{symbol}")["result"]
    return float(r["close"])


def binance_twin(symbol):
    """Delta BTCUSD -> Binance BTCUSDT; None for markets Binance doesn't list (stock perpetuals)."""
    return symbol[:-3] + "USDT" if symbol.endswith("USD") and not symbol.endswith("BUSD") else None


def binance_check(symbol, level, up):
    """Did Binance's perpetual reach the level in the last two 1m candles?"""
    twin = binance_twin(symbol)
    if not twin:
        return {"source": None, "note": "no Binance twin for this market"}
    try:
        k = _get(f"{BINANCE}/fapi/v1/klines", symbol=twin, interval="1m", limit=3)
    except Exception as e:
        return {"source": twin, "error": f"Binance not reachable ({e.__class__.__name__})"}
    hi, lo, last = max(float(x[2]) for x in k[-2:]), min(float(x[3]) for x in k[-2:]), float(k[-1][4])
    best = hi if up else lo
    reached = best >= level if up else best <= level
    short = 0.0 if reached else abs(level - best) / level * 100
    return {"source": twin, "reached": reached, "best": best, "last": last, "short_pct": round(short, 3),
            "check": short > CHECK_PCT}


def _trades(symbol):
    res = _get(f"{DELTA}/v2/trades/{symbol}")["result"]
    tr = res.get("trades", res) if isinstance(res, dict) else res
    return [(int(t["timestamp"]), float(t["price"])) for t in tr]


def _candle_range(symbol, since_us):
    """High and low of Delta's 1m candles covering since_us..now, for a gap in the trades."""
    now = int(time.time())
    start = since_us // 1_000_000 // 60 * 60
    c = _get(f"{DELTA}/v2/history/candles", resolution="1m", symbol=symbol, start=start, end=now)["result"]
    if not c:
        return None
    return max(float(x["high"]) for x in c), min(float(x["low"]) for x in c)


# ---------------------------------------------------------------- rules
def add(symbol, direction, level, repeat=False, note=""):
    symbol = str(symbol).strip().upper()
    if direction not in ("rises", "falls"):
        raise ValueError("direction must be 'rises' or 'falls'")
    level = float(level)
    if level <= 0:
        raise ValueError("level must be above 0")
    if symbol not in {p["symbol"] for p in products()}:
        raise ValueError(f"{symbol} is not a live Delta Exchange India perpetual")
    price = delta_price(symbol)
    if direction == "rises" and price >= level:
        raise ValueError(f"{symbol} is already at {price:g}, at or above {level:g}: use 'falls to', or a higher level")
    if direction == "falls" and price <= level:
        raise ValueError(f"{symbol} is already at {price:g}, at or below {level:g}: use 'rises to', or a lower level")
    r = {"id": secrets.token_hex(4), "symbol": symbol, "direction": direction, "level": level,
         "repeat": bool(repeat), "note": str(note)[:200], "active": True, "armed": True,
         "created": int(time.time() * 1000), "price_at_create": price, "fired": 0, "last_fired": None}
    with _lock:
        _load().append(r)
        _save()
    return r


# ---------------------------------------------------------------- daily levels
# "Rises to the previous day's high" and "falls to the previous day's low", reset
# every day at 00:00 UTC (05:30 IST) from Delta's own daily candles. Each alerts
# every time the level is reached that day (re-arming as for any "every time" rule).
AUTO = {"pd_high": ("rises", "previous-day high"), "pd_low": ("falls", "previous-day low")}
_auto_tried = {}          # symbol -> last failed attempt (retry after a minute)


def _utc_day(ts=None):
    return time.strftime("%Y-%m-%d", time.gmtime(ts or time.time()))


def daily_levels(symbol):
    """(high, low, date) of Delta's last completed UTC day."""
    now = int(time.time())
    today0 = now // 86400 * 86400
    c = _get(f"{DELTA}/v2/history/candles", resolution="1d", symbol=symbol, start=today0 - 3 * 86400, end=now)["result"]
    prev = [x for x in c if int(x["time"]) == today0 - 86400]
    if not prev:
        raise ValueError(f"no completed daily candle for {symbol}")
    return float(prev[0]["high"]), float(prev[0]["low"]), _utc_day(today0 - 86400)


def _set_level(r, level, day_of, price):
    up = r["direction"] == "rises"
    r.update(level=level, level_from=day_of, level_day=_utc_day(), price_at_create=price)
    # Already past the level when the day starts: wait for price to come back first.
    r["armed"] = price < level if up else price > level
    r["beyond_at_reset"] = not r["armed"]


def add_daily(symbol):
    """Both daily-level alerts for one market; existing ones are kept."""
    symbol = str(symbol).strip().upper()
    if symbol not in {p["symbol"] for p in products()}:
        raise ValueError(f"{symbol} is not a live Delta Exchange India perpetual")
    hi, lo, day_of = daily_levels(symbol)
    price = delta_price(symbol)
    made = []
    with _lock:
        have = {(r["symbol"], r.get("auto")) for r in _load()}
        for key, (direction, label) in AUTO.items():
            if (symbol, key) in have:
                continue
            r = {"id": secrets.token_hex(4), "symbol": symbol, "direction": direction, "auto": key, "label": label,
                 "repeat": True, "note": "", "active": True, "created": int(time.time() * 1000),
                 "fired": 0, "last_fired": None}
            _set_level(r, hi if key == "pd_high" else lo, day_of, price)
            _rules.append(r)
            made.append(dict(r))
        _save()
    return made


def _refresh_auto():
    """At each new UTC day, move every daily-level alert to the day just completed."""
    today = _utc_day()
    with _lock:
        due = sorted({r["symbol"] for r in _load() if r.get("auto") and r.get("level_day") != today})
    for sym in due:
        if time.time() - _auto_tried.get(sym, 0) < 60:
            continue
        try:
            hi, lo, day_of = daily_levels(sym)
            price = delta_price(sym)
        except Exception:
            _auto_tried[sym] = time.time()
            continue
        with _lock:
            for r in _rules:
                if r["symbol"] == sym and r.get("auto") and r.get("level_day") != today:
                    _set_level(r, hi if r["auto"] == "pd_high" else lo, day_of, price)
            _save()
        _feed.pop(sym, None)          # start the trade window fresh at the new level


def remove(rid):
    with _lock:
        n = len(_load())
        _rules[:] = [r for r in _rules if r["id"] != rid]
        _save()
        return len(_rules) < n


def toggle(rid):
    with _lock:
        r0 = next((dict(r) for r in _load() if r["id"] == rid), None)
    if r0 is None:
        return None
    price = None
    if not r0["active"]:                      # resuming: don't fire at once if price is already past
        try:
            price = delta_price(r0["symbol"])
        except Exception:
            pass
    with _lock:
        for r in _rules:
            if r["id"] == rid:
                r["active"] = not r["active"]
                if r["active"]:
                    up = r["direction"] == "rises"
                    r["armed"] = True if price is None or r.get("level") is None else (price < r["level"] if up else price > r["level"])
                _save()
                return dict(r)
    return None


# ---------------------------------------------------------------- firing
def notify(title, text):
    """macOS notification with a sound. Text goes in as arguments, never into the script."""
    script = ('on run argv\n display notification (item 2 of argv) with title (item 1 of argv) '
              'sound name "Glass"\nend run')
    try:
        subprocess.run(["osascript", "-e", script, title[:120], text[:250]], timeout=10, capture_output=True)
        return True
    except Exception:
        return False


def _context(a):
    try:
        from sentiment import trend
        t = trend.build(a["symbol"])
        a["context"] = {"dirs": {r["tf"]: r["direction"] for r in t["rows"]}, "summary": t["summary"]["text"],
                        "prev_day": t["levels"].get("prev_day"), "prev_week": t["levels"].get("prev_week")}
    except Exception as e:
        a["context_error"] = str(e)[:160]
    a.pop("context_pending", None)
    _update_fired(a)


def _fire(r, price, extreme, gap_filled):
    up = r["direction"] == "rises"
    chk = binance_check(r["symbol"], r["level"], up)
    a = {"id": secrets.token_hex(5), "rule": r["id"], "at": int(time.time() * 1000), "symbol": r["symbol"],
         "direction": r["direction"], "level": r["level"], "price": price, "extreme": extreme,
         "note": r["note"], "binance": chk, "gap_filled": gap_filled, "context_pending": True}
    _append_fired(a)
    verb = "rose to" if up else "fell to"
    what = f"{r['label']} {r['level']:g}" if r.get("label") else f"{r['level']:g}"
    a["label"] = r.get("label")
    title = f"Tiyaa · {r['symbol']} {verb} {what}"
    line = f"Delta {price:g}"
    if chk.get("source") and "reached" in chk:
        line += " · Binance also reached it" if chk["reached"] else f" · CHECK: Binance {chk['short_pct']}% short"
    if r["note"]:
        line += f" · {r['note']}"
    a["notified"] = notify(title, line)
    threading.Thread(target=_context, args=(a,), daemon=True).start()
    return a


def _evaluate(r, hi, lo, price, gap_filled):
    """One rule against the highest and lowest trade since the last read."""
    up = r["direction"] == "rises"
    L = r["level"]
    if not r["armed"]:
        back = L * (1 - REARM_PCT / 100) if up else L * (1 + REARM_PCT / 100)
        if (price <= back if up else price >= back) and time.time() * 1000 - (r["last_fired"] or 0) > MIN_GAP_S * 1000:
            r["armed"] = True
        return None
    if (hi >= L) if up else (lo <= L):
        r["fired"] += 1
        r["last_fired"] = int(time.time() * 1000)
        r["armed"] = False
        if not r["repeat"]:
            r["active"] = False
        return (dict(r), price, hi if up else lo, gap_filled)   # fired outside the lock
    return None


def _poll(symbol, rs):
    f = _feed.setdefault(symbol, {})
    trades = _trades(symbol)
    if not trades:
        return
    trades.sort()
    last_us = f.get("last_trade_us")
    new = [p for ts, p in trades if last_us is None or ts > last_us]
    gap = last_us is not None and trades[0][0] > last_us
    f.update(price=trades[-1][1], ts=trades[-1][0] // 1000, ok_at=int(time.time() * 1000), error=None,
             last_trade_us=trades[-1][0])
    if last_us is None or not new:
        return                         # first read only sets the starting point
    hi, lo = max(new), min(new)
    if gap:
        try:
            rng = _candle_range(symbol, last_us)
            if rng:
                hi, lo = max(hi, rng[0]), min(lo, rng[1])
        except Exception:
            pass
    with _lock:
        hits = [h for h in (_evaluate(r, hi, lo, trades[-1][1], gap) for r in rs) if h]
        _save()
    for h in hits:
        _fire(*h)


def _loop():
    _state.update(running=True, started=int(time.time() * 1000))
    while True:
        try:
            _refresh_auto()
            with _lock:
                live = [r for r in _load() if r["active"] and r.get("level") is not None]
            by = {}
            for r in live:
                by.setdefault(r["symbol"], []).append(r)
            for sym, rs in by.items():
                try:
                    _poll(sym, rs)
                except Exception as e:
                    _feed.setdefault(sym, {})["error"] = f"{e.__class__.__name__}: {str(e)[:120]}"
            for sym in list(_feed):
                if sym not in by:
                    _feed.pop(sym, None)       # unwatched: start fresh if watched again
            _state["error"] = None
        except Exception as e:
            _state["error"] = str(e)[:200]
        time.sleep(POLL_S)


def status():
    now = int(time.time() * 1000)
    feeds = {}
    for sym, f in list(_feed.items()):
        age = (now - f["ok_at"]) / 1000 if f.get("ok_at") else None
        feeds[sym] = {"price": f.get("price"), "age_s": None if age is None else round(age, 1),
                      "stale": age is None or age > STALE_S, "error": f.get("error")}
    with _lock:
        active = sum(1 for r in _load() if r["active"])
    return {"running": _state["running"], "error": _state["error"], "active": active, "feeds": feeds,
            "poll_s": POLL_S}


def start_background():
    threading.Thread(target=_loop, name="price-alerts", daemon=True).start()
