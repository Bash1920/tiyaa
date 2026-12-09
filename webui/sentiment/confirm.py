"""Trade confirmation: how often plans like this one actually worked.

A plan's R:R fixes the win rate it NEEDS to break even after costs:
    a win pays rr - cost, a loss costs 1 + cost (in R)  ->  needed = (1 + cost) / (rr + 1)
What it ACHIEVES can only be measured. This module replays the planner's own
rules on past candles for the same instrument: at fixed times each past day it
rebuilds the levels the panel would have shown (1h support/resistance, the
opening range, VWAP, the expected day range from the daily ATR), makes the Buy
and the Sell plan with plan.make, and scores each on the 15-minute candles
that followed with plan.score (target 1 or stop first; a candle touching both
counts as the stop; else marked to the session close; net of costs).

Similar plans = same instrument, same side, R:R in the same band (under 0.5,
0.5-1, 1-1.5, 1.5-2.5, 2.5+): win rate depends on how far the target is. Their win rate
(target reached), with the plans you logged live added in, is compared with
what the current plan needs:
    Go     beats it by 2+ standard errors, and similar plans made money on average
    Weak   beats it, by less than that
    Hold   within 1 standard error either way: no measurable edge
    Avoid  below it by more than 1 standard error
    Not enough history  under 30 similar plans
Not replayable, so left out of the replay: OI walls, option-straddle and VIX
expected moves (no stored history of option chains), and the sentiment lean.
"""
import math
import threading
import time
from bisect import bisect_left
from datetime import datetime, time as dtime, timedelta, timezone

from lab import data as labdata
from . import plan, service

MIN_N = 30
RR_BANDS = [(0, 0.5), (0.5, 1.0), (1.0, 1.5), (1.5, 2.5), (2.5, float("inf"))]
CACHE_S = 6 * 3600
BAR_MS = 15 * 60_000
_cache: dict = {}
_locks: dict = {}
_glock = threading.Lock()


# ---------------------------------------------------------------- data
def _frame(snap, tf, bars):
    """Candles for the instrument the snapshot actually read, as a list of dicts."""
    sym, res = snap["symbol"], str(snap.get("resolved") or "")
    kind, feed = labdata.classify(sym)
    if res.endswith("USDT") or kind == "binance":
        df = labdata._binance(res if res.endswith("USDT") else feed, tf, bars)
    elif snap.get("mcx") or not res:
        df = labdata._backend(sym, tf, bars)[0]          # MCX: only the backend has it (1000 bars)
    else:
        try:                                             # NSE indices and stocks, forex, futures: 60 days of 15m
            df = labdata._yahoo(res, tf, bars)
        except Exception:
            df = labdata._backend(sym, tf, bars)[0]
    return [{"time": int(ts.value // 1_000_000), "open": r.open, "high": r.high, "low": r.low,
             "close": r.close, "volume": r.volume} for ts, r in zip(df.index, df.itertuples())]


def _market(snap):
    if snap.get("indian"):
        return service.IST, (9, 15), [10, 11, 12, 13, 14]
    if snap.get("mcx"):
        return service.IST, (9, 0), list(range(10, 23))
    return timezone.utc, (0, 0), list(range(2, 23, 2))


# ---------------------------------------------------------------- levels, as the engine finds them
def _pivots(h1, window=10):
    """(index, price) of 1h swing highs and lows (patterns.find_support_resistance)."""
    out = []
    for i in range(window, len(h1) - window):
        seg = h1[i - window:i + window + 1]
        if h1[i]["high"] == max(b["high"] for b in seg):
            out.append((i, h1[i]["high"]))
        if h1[i]["low"] == min(b["low"] for b in seg):
            out.append((i, h1[i]["low"]))
    return out


def _levels_at(h1, piv, end, spot, window=10, n=300, keep=6):
    """Supports and resistances the 1h frame showed with bars [end-n+1 .. end] closed."""
    start = end - n + 1
    last = h1[end]["close"]
    cand = sorted(((i, p) for i, p in piv if start + window <= i <= end - window), reverse=True)
    kept = []
    for _, p in cand:
        if all(abs(p - k) / last > 0.003 for k in kept):
            kept.append(p)
    kept = sorted(kept, key=lambda p: abs(p - last))[:keep]
    sup = sorted((p for p in kept if p < spot), reverse=True)[:3]
    res = sorted(p for p in kept if p > spot)[:3]
    return sup, res


def _atr_by_day(d1, tz):
    """date -> (atr % of prev close, prev close), from daily bars before that date (Wilder, 14)."""
    out, atr, prev = {}, None, None
    trs = []
    for b in d1:
        day = datetime.fromtimestamp(b["time"] / 1000, tz).date()
        if prev is not None and atr is not None:
            out[day + timedelta(days=1)] = (atr / prev * 100, prev)    # known from the next day on
        tr = b["high"] - b["low"] if prev is None else max(b["high"] - b["low"], abs(b["high"] - prev), abs(b["low"] - prev))
        trs.append(tr)
        if len(trs) == 14:
            atr = sum(trs) / 14
        elif len(trs) > 14:
            atr += (tr - atr) / 14
        prev = b["close"]
    return out


def _atr_for(atr_map, day):
    for k in range(5):                     # weekends and holidays: the last trading day's figure
        hit = atr_map.get(day - timedelta(days=k))
        if hit:
            return hit
    return None


# ---------------------------------------------------------------- replay
def replay(snap):
    """Every past Buy and Sell plan at the fixed times, scored. -> list of (side, verdict, rr, fee_r, outcome, r)."""
    tz, (oh, om), hours = _market(snap)
    m15 = _frame(snap, "15m", 6000)
    h1 = _frame(snap, "1h", 2000)
    d1 = _frame(snap, "1d", 400)
    if len(m15) < 100 or len(h1) < 150 or len(d1) < 20:
        return []
    atr_map = _atr_by_day(d1, tz)
    piv = _pivots(h1)
    h1_times = [b["time"] for b in h1]
    m15_times = [b["time"] for b in m15]
    last_ms = m15[-1]["time"] + BAR_MS
    by_day: dict = {}
    for b in m15:
        by_day.setdefault(datetime.fromtimestamp(b["time"] / 1000, tz).date(), []).append(b)
    base = {k: snap.get(k) for k in ("symbol", "resolved", "indian", "mcx")}
    out = []
    for day, bars in sorted(by_day.items()):
        bars = [b for b in bars if datetime.fromtimestamp(b["time"] / 1000, tz).time() >= dtime(oh, om)]
        if not bars:
            continue                                         # (NSE feeds carry 09:00-09:15 pre-open bars)
        first = datetime.fromtimestamp(bars[0]["time"] / 1000, tz)
        if (first.hour, first.minute) != (oh, om):
            continue                                         # day without its opening bar
        orng = {"high": bars[0]["high"], "low": bars[0]["low"]}
        av = _atr_for(atr_map, day)
        for hr in hours:
            t = int(datetime(day.year, day.month, day.day, hr, 0, tzinfo=tz).timestamp() * 1000)
            today = [b for b in bars if b["time"] + BAR_MS <= t]
            if len(today) < 2:
                continue
            spot = today[-1]["close"]
            end = bisect_left(h1_times, t - 3600_000 + 1) - 1          # last 1h bar closed by t
            if end < 150 or h1[end]["time"] + 3600_000 > t:
                continue
            sup, res = _levels_at(h1, piv, end, spot)
            vol = sum(b["volume"] or 0 for b in today)
            vwap = (sum((b["high"] + b["low"] + b["close"]) / 3 * (b["volume"] or 0) for b in today) / vol) if vol > 0 else None
            exp = None
            if av:
                pct = 0.75 * av[0]
                exp = {"low": av[1] * (1 - pct / 100), "high": av[1] * (1 + pct / 100), "anchor": av[1], "pct": pct}
            s = dict(base, spot=spot, at=t, lean=None,
                     range={"expected": exp, "opening_range": orng, "vwap": vwap, "walls": None,
                            "supports": sup, "resistances": res})
            for side in ("buy", "sell"):
                p = plan.make(s, side)
                if not p["t1"]:
                    continue
                rec = {"at": t, "side": side, "entry": p["entry"], "stop": p["stop"], "t1": p["t1"],
                       "fee_r": p["fee_r"], "indian": s["indian"], "mcx": s["mcx"], "date": day.isoformat()}
                if plan._close_ms(rec) > last_ms:
                    continue                                 # its session has not finished in the data
                sc = plan.score(rec, m15[bisect_left(m15_times, t):], now=last_ms)
                if sc:
                    out.append((side, p["verdict"], p["rr"], p["fee_r"], sc[0], sc[1]))
    return out


def _history(snap):
    sym = snap["symbol"]
    with _glock:
        lock = _locks.setdefault(sym, threading.Lock())
    with lock:
        hit = _cache.get(sym)
        if hit and time.time() - hit[0] < CACHE_S:
            return hit[1]
        rows = replay(snap)
        _cache[sym] = (time.time(), rows)
        return rows


# ---------------------------------------------------------------- confirmation
def needed(p):
    """Win rate (0-1) this plan needs to break even after costs."""
    if not p.get("t1") or not p.get("rr"):
        return None
    return (1 + p["fee_r"]) / (p["rr"] + 1)


def rr_band(rr):
    """Plans are similar when their target sits about as far away, measured in stops."""
    for lo, hi in RR_BANDS:
        if lo <= rr < hi:
            return lo, hi
    return RR_BANDS[-1]


def _live(symbol, side, lo, hi):
    """Your logged plans for this instrument, side and R:R band, scored."""
    rows = [r for r in plan._records() if r["kind"] == "user" and r["symbol"] == symbol
            and r["side"] == side and lo <= (r.get("rr") or 0) < hi]
    if not rows:
        return []
    try:
        bars = plan._candles(symbol)
    except Exception:
        return []
    out = []
    for r in rows:
        s = plan.score(r, bars)
        if s:
            out.append(s)
    return out


def confirm(snap, p):
    """The confirmation box for plan `p` made from `snap`."""
    need = needed(p)
    side, verdict = p["side"], p["verdict"]
    try:
        hist = _history(snap)
        err = None
    except Exception as e:                                   # no history from the feed
        hist, err = [], str(e)[:160]
    band_lo, band_hi = rr_band(p["rr"])
    sim = [(o, r) for s, _, rr, _, o, r in hist if s == side and band_lo <= rr < band_hi]
    live = _live(snap["symbol"], side, band_lo, band_hi)
    rows = sim + live
    n = len(rows)
    wins = sum(o == "target" for o, _ in rows)
    won = wins / n if n else None
    avg_r = sum(r for _, r in rows) / n if n else None
    out = {"needed": need, "won": won, "n": n, "rr_band": [band_lo, None if band_hi == float("inf") else band_hi], "n_backtest": len(sim), "n_live": len(live),
           "wins": wins, "stops": sum(o == "stop" for o, _ in rows), "closes": sum(o == "close" for o, _ in rows),
           "avg_r": avg_r, "replayed": len(hist), "error": err, "min_n": MIN_N}
    if need is None:
        out.update(band="none", edge=None, se=None, why="No target inside the day's range, so there is nothing to confirm.")
        return out
    if n < MIN_N:
        out.update(band="unproven", edge=None, se=None,
                   why=f"Only {n} similar plans so far; {MIN_N} are needed before a reading.")
        return out
    edge = won - need
    se = math.sqrt(max(won * (1 - won), 0.01) / n)
    if edge >= 2 * se and avg_r > 0:
        band, why = "go", "Similar plans beat the win rate this one needs, clearly, and made money on average."
    elif edge > se:
        band, why = "weak", "Similar plans beat what this one needs, but not by enough to rule out luck."
    elif edge >= -se:
        band, why = "hold", "Similar plans won about as often as this one needs: no measurable edge."
    else:
        band, why = "avoid", "Similar plans won less often than this one needs to break even."
    out.update(band=band, edge=edge, se=se, why=why)
    return out
