"""Option-chain history, so the OI readings can be tested later.

The lean's option-chain readings (option writing near the money, PCR, futures
build-up, OI walls, the ATM straddle's expected move) and India VIX cannot be
replayed: nobody stores past option chains for free. This saves them.

Every 15 minutes while NSE is open (09:15 to 15:30 IST, weekdays), a background
thread fetches each index's chain from the backend (Groww live when configured)
and appends a compact snapshot: spot, futures, the summary and brief the panel
reads, every strike's LTP / OI / OI change / IV / volume, and India VIX.
One file per index per month, about 0.2 MB a day each:
    webui/sentiment/chains/NIFTY-2026-12.jsonl      (git-ignored)

After 4-6 weeks there is enough to replay the OI readings the way
confirm.py replays the price readings.
"""
import json
import threading
import time
from datetime import datetime
from pathlib import Path

import requests

from lab import TIYAA_URL
from . import service

DIR = Path(__file__).resolve().parent / "chains"
SYMBOLS = ["NIFTY", "BANKNIFTY"]
EVERY_S = 15 * 60
_last: dict = {}


def _get(path, timeout=180):
    r = requests.get(f"{TIYAA_URL}/api/v1/{path}", timeout=timeout)
    r.raise_for_status()
    return r.json()


def _leg(x):
    if not x:
        return None
    return {k: x.get(k) for k in ("ltp", "oi", "oi_change", "volume", "iv", "delta", "buildup")}


def compact(d, vix):
    """What a later replay needs, without the presentation fields."""
    return {
        "at": int(time.time() * 1000), "symbol": d.get("symbol"), "source": d.get("source"), "live": d.get("live"),
        "spot": d.get("spot"), "spot_time": d.get("spot_time"), "expiry": d.get("expiry"),
        "days_to_expiry": d.get("days_to_expiry"), "atm": d.get("atm"), "step": d.get("step"), "lot": d.get("lot"),
        "futures": [{k: f.get(k) for k in ("expiry", "ltp", "change_pct", "oi", "oi_change", "oi_change_pct",
                                          "volume", "buildup", "basis")} for f in (d.get("futures") or [])[:2]],
        "summary": d.get("summary"), "brief": d.get("brief"),
        "chain": [{"strike": s["strike"], "CE": _leg(s.get("CE")), "PE": _leg(s.get("PE"))} for s in d.get("chain") or []],
        "vix": {k: vix.get(k) for k in ("ltp", "change_pct", "prev_close")} if vix else None,
    }


def save(symbol):
    """Fetch and append one snapshot. Returns the record, or raises."""
    d = _get(f"fno/{symbol}?strikes=10")
    if not d.get("available"):
        raise ValueError(d.get("reason") or "option chain not available")
    today = datetime.now(service.IST).date().isoformat()
    if d.get("session") and d["session"] != today:
        raise ValueError(f"chain is from {d['session']}, not today (exchange holiday?)")
    try:
        vix = _get("quote/INDIAVIX", timeout=20)
        vix = vix if vix.get("available") else None
    except requests.RequestException:
        vix = None
    rec = compact(d, vix)
    DIR.mkdir(exist_ok=True)
    month = datetime.now(service.IST).strftime("%Y-%m")
    with (DIR / f"{symbol}-{month}.jsonl").open("a") as f:
        f.write(json.dumps(rec, separators=(",", ":")) + "\n")
    return rec


def status():
    """How much history is saved, per index: snapshots, trading days, first and last day."""
    out = {}
    for sym in SYMBOLS:
        days, n = set(), 0
        for p in sorted(DIR.glob(f"{sym}-*.jsonl")) if DIR.exists() else []:
            for line in p.read_text().splitlines():
                try:
                    at = json.loads(line)["at"]
                except (ValueError, KeyError):
                    continue
                n += 1
                days.add(datetime.fromtimestamp(at / 1000, service.IST).date().isoformat())
        out[sym] = {"snapshots": n, "days": len(days), "first": min(days) if days else None,
                    "last": max(days) if days else None}
    return out


def _due(now):
    """On the quarter hours of the NSE session (09:15, 09:30, ... 15:30)."""
    m = now.hour * 60 + now.minute
    return now.weekday() < 5 and 9 * 60 + 15 <= m <= 15 * 60 + 30 and service.traded_today("nse", now)


def _loop():
    while True:
        try:
            now = datetime.now(service.IST)
            slot = now.replace(minute=now.minute - now.minute % 15, second=0, microsecond=0)
            if _due(now):
                for sym in SYMBOLS:
                    if _last.get(sym) == slot:
                        continue
                    try:
                        save(sym)
                        _last[sym] = slot
                    except Exception as e:      # retried next minute, then the next slot
                        print(f"[chains] {sym}: {e.__class__.__name__}: {e}", flush=True)
        except Exception as e:
            print(f"[chains] loop: {e}", flush=True)
        time.sleep(60)


def start_background():
    threading.Thread(target=_loop, name="chain-saver", daemon=True).start()
