"""Trade plans from the day's levels, and a record of how they worked out.

The trader picks the direction from their own chart; this module supplies
entry, stop, targets and a plain verdict on whether there is room for the
trade. It does not pick the direction.

    Buy:  stop just below the nearest support under price (put-OI wall,
          opening-range low, VWAP, 1h support, expected day low), at least
          0.15 and at most 0.75 of the day's expected move away. Target 1 is
          the nearest resistance above price (call-OI wall, opening-range high,
          VWAP, 1h resistance), capped at the expected day high; target 2 the
          next one inside it. Sell is the mirror image.
    Verdict, on R:R after costs: Take at 1.5 or more, Marginal from 1 to 1.5,
    Skip below 1 (or with less than 0.1 of the expected move to target 1).

Every plan the trader opens during market hours is logged, and so is the
"sentiment call": Buy when the lean is bullish (2+ more bullish readings than
bearish) and the Buy plan is a Take, Sell for the mirror case. Each is scored
on the 5-minute candles that follow: stop first (-1R; a candle touching both
counts as the stop), target 1 first (+R:R), or neither by the session close
(marked to the close), all net of costs. The sentiment call stays hidden in
the panel until it has 30 scored trades and an average profit 2+ standard
errors above zero (confirm.lean_replay also tests it on 60 replayed days).
Log: sentiment/plans.jsonl (git-ignored).
"""
import json
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

from lab import TIYAA_URL, data as labdata
from . import service

HERE = Path(__file__).resolve().parent
LOG = HERE / "plans.jsonl"
EVERY_MS = 15 * 60_000          # one logged plan per instrument, side and kind per 15 minutes
SHOW_AFTER = 30                 # sentiment-call trades needed before it is shown as a call
TAKE, MARGINAL = 1.5, 1.0
_lock = threading.Lock()
_cache: dict = {}


def _fee(snap):
    """Round-trip cost for the instrument actually traded, not the feed it is read from."""
    resolved = str(snap.get("resolved") or "")
    # XAUUSD is read from PAX Gold on Binance, but traded as spot gold.
    if resolved == "PAXGUSDT":
        return labdata.DEFAULT_FEE["gold"]
    if resolved.endswith("=X"):
        return labdata.DEFAULT_FEE["forex"]
    if snap.get("mcx"):
        return labdata.DEFAULT_FEE["mcx"]
    if snap.get("indian"):
        return labdata.DEFAULT_FEE["india"]
    try:
        return labdata.DEFAULT_FEE[labdata.market(snap.get("symbol", ""))]
    except Exception:
        return labdata.DEFAULT_FEE["other"]


def _dp(price):
    """Decimals a trader reads this price with: NIFTY 2, USDJPY 3, EURUSD 5."""
    return 2 if price >= 1000 else 3 if price >= 50 else 5


def _levels(snap):
    """Every level on the panel, named, for picking stops and targets."""
    R = snap.get("range") or {}
    out = []
    w = R.get("walls") or {}
    if w.get("support"):
        out.append((w["support"], "put-OI wall"))
    if w.get("resistance"):
        out.append((w["resistance"], "call-OI wall"))
    o = R.get("opening_range") or {}
    if o.get("low"):
        out.append((o["low"], "opening-range low"))
    if o.get("high"):
        out.append((o["high"], "opening-range high"))
    if R.get("vwap"):
        out.append((R["vwap"], "VWAP"))
    for v in R.get("supports") or []:
        out.append((v, "1h support"))
    for v in R.get("resistances") or []:
        out.append((v, "1h resistance"))
    return out


def make(snap: dict, side: str) -> dict:
    """Entry, stop and targets for `side` ('buy' or 'sell') from the snapshot's levels."""
    side = side.lower()
    if side not in ("buy", "sell"):
        raise ValueError("side must be buy or sell")
    spot = snap.get("spot")
    R = snap.get("range") or {}
    exp = R.get("expected")
    if not spot:
        raise ValueError("no price for this instrument")
    move = (exp["high"] - exp["anchor"]) if exp else spot * 0.005   # one side of the expected day move
    sgn = 1 if side == "buy" else -1
    buf, min_stop, max_stop, min_tgt = 0.05 * move, 0.15 * move, 0.75 * move, 0.10 * move

    lv = _levels(snap)
    if exp:
        lv += [(exp["low"], "expected day low"), (exp["high"], "expected day high")]
    # Stop: the nearest level on the losing side that leaves at least the minimum distance.
    behind = sorted(((v, n) for v, n in lv if sgn * (spot - v) > 0), key=lambda x: sgn * (spot - x[0]))
    stop, stop_src = None, None
    for v, n in behind:
        s = v - sgn * buf
        if sgn * (spot - s) >= min_stop:
            stop, stop_src = s, f"just {'below' if sgn > 0 else 'above'} {n} ({service._fmt(v, _dp(spot))})"
            break
    if stop is None or sgn * (spot - stop) > max_stop:
        stop = spot - sgn * max_stop
        stop_src = "¾ of the expected move (no level close enough)"
    risk = abs(spot - stop)

    # Targets: levels on the winning side, inside the expected day range.
    edge = (exp["high"] if sgn > 0 else exp["low"]) if exp else None
    ahead = [(v, n) for v, n in lv if sgn * (v - spot) > 0 and (edge is None or sgn * (edge - v) >= 0)]
    if edge is not None and sgn * (edge - spot) > 0 and not any(abs(v - edge) < 1e-9 for v, _ in ahead):
        ahead.append((edge, "expected day " + ("high" if sgn > 0 else "low")))
    # The expected range's edges are reference lines, not levels price stalls at: one
    # right next to price is not a target. Real walls and S/R that close still block.
    ahead = [(v, n) for v, n in ahead if not (n.startswith("expected") and abs(v - spot) < min_tgt)]
    ahead.sort(key=lambda x: sgn * (x[0] - spot))
    t1 = ahead[0] if ahead else None
    t2 = next((x for x in ahead[1:] if t1 and sgn * (x[0] - t1[0]) >= min_tgt), None)

    fee = _fee(snap)
    fee_r = spot * fee / risk if risk else 0.0
    rr = abs(t1[0] - spot) / risk if t1 and risk else 0.0
    # After costs a win pays rr - cost and a loss costs 1 + cost (in R).
    rr_net = max((rr - fee_r) / (1 + fee_r), 0.0) if t1 else 0.0
    room = abs(t1[0] - spot) if t1 else 0.0
    f = lambda v: service._fmt(v, _dp(spot))  # noqa: E731
    if not t1:
        verdict, why = "skip", f"Price is already at or beyond the expected day {'high' if sgn > 0 else 'low'}: no room inside the day's range."
    elif rr_net < MARGINAL or room < min_tgt:
        verdict, why = "skip", (f"Only {f(room)} of room to {t1[1]} at {f(t1[0])} against a {f(risk)} stop "
                                f"(R:R {rr_net:.2f} after costs).")
    elif rr_net < TAKE:
        verdict, why = "marginal", f"R:R {rr_net:.2f} after costs: the target is not far beyond the stop distance."
    else:
        verdict, why = "take", f"R:R {rr_net:.2f} after costs: room to {t1[1]} at {f(t1[0])}."
    lean = snap.get("lean")
    want = service.BULL if sgn > 0 else service.BEAR
    agree = ("agrees" if lean == want else "mixed" if lean == "mixed" else "disagrees")
    return {
        "side": side, "entry": spot, "stop": stop, "stop_source": stop_src, "risk": risk,
        "risk_pct": risk / spot * 100,
        "t1": t1[0] if t1 else None, "t1_source": t1[1] if t1 else None,
        "t2": t2[0] if t2 else None, "t2_source": t2[1] if t2 else None,
        "rr": rr, "rr_t2": abs(t2[0] - spot) / risk if t2 and risk else None,
        "fee_pct": fee * 100, "fee_r": fee_r, "rr_net": rr_net,
        "verdict": verdict, "why": why, "lean": lean, "lean_agrees": agree,
        "expected_move": move, "at": snap.get("at"),
    }


def sentiment_call(snap: dict):
    """The lean turned into a call: a Take plan in the lean's direction, else hold."""
    c = snap.get("counts") or {}
    gap = c.get("bullish", 0) - c.get("bearish", 0)
    side = "buy" if gap >= 2 else "sell" if gap <= -2 else None
    if not side:
        return {"call": "hold", "why": "Readings do not lean 2 or more either way.", "plan": None}
    p = make(snap, side)
    if p["verdict"] != "take":
        return {"call": "hold", "why": f"Lean says {side}, but the plan is a {p['verdict']}: {p['why']}", "plan": p}
    return {"call": side, "why": f"Lean {snap['lean']} ({c.get('bullish', 0)}▲ {c.get('bearish', 0)}▼) and room for the trade.", "plan": p}


# ---------------------------------------------------------------- logging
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


def log(snap: dict, p: dict, kind: str) -> bool:
    """Append a plan ('user' or 'sentiment'), at most one per symbol/side/kind per 15 minutes."""
    sym, key = snap["symbol"], snap.get("key") or snap["symbol"]
    with _lock:
        last = next((r for r in reversed(_records())
                     if r.get("key", r["symbol"]) == key and r["side"] == p["side"] and r["kind"] == kind), None)
        if last and snap["at"] - last["at"] < EVERY_MS:
            return False
        tz = service.IST if (snap.get("indian") or snap.get("mcx")) else timezone.utc
        rec = {"at": snap["at"], "symbol": sym, "key": key, "kind": kind, "side": p["side"], "entry": p["entry"],
               "stop": p["stop"], "t1": p["t1"], "rr": p["rr"], "fee_r": p["fee_r"], "verdict": p["verdict"],
               "lean": snap.get("lean"), "indian": snap.get("indian"), "mcx": snap.get("mcx"),
               "date": datetime.fromtimestamp(snap["at"] / 1000, tz).date().isoformat()}
        with LOG.open("a") as f:
            f.write(json.dumps(rec) + "\n")
    return True


# ---------------------------------------------------------------- scoring
def _candles(symbol):
    hit = _cache.get(symbol)
    if hit and time.time() - hit[0] < 120:
        return hit[1]
    r = requests.get(f"{TIYAA_URL}/api/v1/market-data/{requests.utils.quote(symbol)}",
                     params={"timeframe": "5m", "limit": 1000}, timeout=120)
    bars = (r.json().get("data") or []) if r.ok else []
    _cache[symbol] = (time.time(), bars)
    return bars


def _close_ms(rec):
    if not (rec.get("indian") or rec.get("mcx")):
        return rec["at"] + 24 * 3600_000          # 24h markets: give the plan a day
    d = datetime.fromisoformat(rec["date"])
    if rec.get("indian"):
        return int(datetime(d.year, d.month, d.day, 15, 30, tzinfo=service.IST).timestamp() * 1000)
    if rec.get("mcx"):
        return int(datetime(d.year, d.month, d.day, 23, 30, tzinfo=service.IST).timestamp() * 1000)
    return rec["at"] + 24 * 3600_000


def score(rec, bars, now=None):
    """('stop'|'target'|'close', net R) once decided, or None while still open."""
    now = now or int(time.time() * 1000)
    if not rec.get("t1") or not rec.get("stop"):
        return None
    sgn = 1 if rec["side"] == "buy" else -1
    risk = abs(rec["entry"] - rec["stop"])
    if not risk:
        return None
    end = _close_ms(rec)
    fee_r = rec.get("fee_r") or 0
    last = None
    for b in bars:
        if b["time"] < rec["at"] or b["time"] + 5 * 60_000 > now:
            continue                      # before the plan, or a candle still forming
        if b["time"] >= end:
            break
        hit_stop = (b["low"] <= rec["stop"]) if sgn > 0 else (b["high"] >= rec["stop"])
        hit_t1 = (b["high"] >= rec["t1"]) if sgn > 0 else (b["low"] <= rec["t1"])
        if hit_stop:
            return "stop", -1 - fee_r
        if hit_t1:
            return "target", abs(rec["t1"] - rec["entry"]) / risk - fee_r
        last = b
    if now >= end and last:
        return "close", sgn * (last["close"] - rec["entry"]) / risk - fee_r
    return None


def _summ(rows):
    n = len(rows)
    if not n:
        return {"n": 0}
    rs = [r for _, r in rows]
    avg = sum(rs) / n
    sd = (sum((r - avg) ** 2 for r in rs) / max(n - 1, 1)) ** 0.5
    return {"n": n, "target": sum(o == "target" for o, _ in rows), "stop": sum(o == "stop" for o, _ in rows),
            "close": sum(o == "close" for o, _ in rows), "avg_r": round(avg, 3), "total_r": round(sum(rs), 2),
            "z": round(avg / (sd / n ** 0.5), 1) if n > 1 and sd > 0 else None}


def stats(symbol: str | None = None, key: str | None = None) -> dict:
    """Scored plans for one instrument (all its names), and the sentiment call across all."""
    recs = _records()
    key = (key or symbol or "").upper()
    k = lambda r: r.get("key", r["symbol"])  # noqa: E731
    by_sym: dict = {}
    for r in recs:
        by_sym.setdefault(r["symbol"], []).append(r)
    scored = {}
    pending = 0
    for sym, rows in by_sym.items():
        if symbol and not any(k(r) == key for r in rows) and not any(r["kind"] == "sentiment" for r in rows):
            continue
        try:
            bars = _candles(sym)
        except requests.RequestException:
            continue
        for r in rows:
            s = score(r, bars)
            if s is None:
                pending += k(r) == key
            else:
                scored[id(r)] = s
    mine = [r for r in recs if not symbol or k(r) == key]
    user = [(r, scored[id(r)]) for r in mine if r["kind"] == "user" and id(r) in scored]
    out = {"symbol": symbol, "user": _summ([s for _, s in user]),
           "by_verdict": {v: _summ([s for r, s in user if r["verdict"] == v]) for v in ("take", "marginal", "skip")},
           "pending": pending}
    sent_all = [scored[id(r)] for r in recs if r["kind"] == "sentiment" and id(r) in scored]
    sa = _summ(sent_all)
    sa["shown"] = sa["n"] >= SHOW_AFTER and (sa.get("z") or 0) >= 2
    sa["needed"] = SHOW_AFTER
    out["sentiment_call"] = sa
    return out
