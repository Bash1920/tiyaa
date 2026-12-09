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


def _levels_at(h1, piv, end, spot, window=10, n=300, keep=6, piv_idx=None):
    """Supports and resistances the 1h frame showed with bars [end-n+1 .. end] closed."""
    start = end - n + 1
    last = h1[end]["close"]
    if piv_idx is not None:                  # pivots are in index order: take only the window's
        piv = piv[bisect_left(piv_idx, start + window):bisect_left(piv_idx, end - window + 1)]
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
def _sma_at(pref, i, n):
    """Average of closes[i-n+1 .. i] from prefix sums, or None."""
    return (pref[i + 1] - pref[i + 1 - n]) / n if i + 1 >= n else None


def _trend(close, pref, i):
    """The engine's trend label (insight.trend_label) as a reading direction."""
    s20, s50 = _sma_at(pref, i, 20), _sma_at(pref, i, 50)
    if s20 is None or s50 is None:
        return service.NA
    return service.BULL if close > s20 > s50 else service.BEAR if close < s20 < s50 else service.NEUTRAL


def _prefix(frame):
    out = [0.0]
    for b in frame:
        out.append(out[-1] + b["close"])
    return out


LONG = {"BTC-USD": ("BTCUSDT", None), "XAUUSD": ("PAXGUSDT", None),
        "NIFTY": (None, "NIFTY"), "BANKNIFTY": (None, "BANKNIFTY"), "SENSEX": (None, "SENSEX")}
LONG_FROM = "2021-01-01"     # BTC and gold: years since 2021; NSE indices: since Jan 2022


def _long_frames(key):
    """15m, 1h, 1d bars from the research store for the instruments it keeps, else None."""
    from research import store
    if key not in LONG:
        return None
    pair, nse = LONG[key]
    out = {}
    for tf in ("15m", "1h", "1d"):
        df = store.load(f"{pair}_{tf}") if pair else store.nse_frame(nse, tf)
        if df is None or not len(df):
            return None
        df = df[df.index >= LONG_FROM]
        if pair == "PAXGUSDT":
            df = df[df.index.dayofweek < 5]      # spot gold does not trade at the weekend; PAX Gold does
        out[tf] = df
    return {tf: [{"time": int(ts.value // 1_000_000), "open": r.open, "high": r.high, "low": r.low,
                  "close": r.close, "volume": r.volume} for ts, r in zip(df.index, df.itertuples())]
            for tf, df in out.items()}


def replay(snap, frames=None):
    """Every past moment at the fixed times: the Buy and Sell plans, scored, and the lean, scored.

    -> {"plans": [(side, verdict, rr, fee_r, outcome, r, lean)],
        "leans": [{"lean", "dirs", "move"}]}   move = price change over the next 60 min (or to the close)
    """
    tz, (oh, om), hours = _market(snap)
    if frames:
        m15, h1, d1 = frames["15m"], frames["1h"], frames["1d"]
    else:
        m15 = _frame(snap, "15m", 6000)
        h1 = _frame(snap, "1h", 2000)
        d1 = _frame(snap, "1d", 400)
    if len(m15) < 100 or len(h1) < 150 or len(d1) < 20:
        return {"plans": [], "leans": []}
    p15, p1h, p1d = _prefix(m15), _prefix(h1), _prefix(d1)
    d1_days = [datetime.fromtimestamp(b["time"] / 1000, tz).date() for b in d1]
    atr_map = _atr_by_day(d1, tz)
    piv = _pivots(h1)
    piv_idx = [i for i, _ in piv]
    h1_times = [b["time"] for b in h1]
    m15_times = [b["time"] for b in m15]
    m15_ends = [x + BAR_MS for x in m15_times]
    last_ms = m15[-1]["time"] + BAR_MS
    by_day: dict = {}
    for b in m15:
        by_day.setdefault(datetime.fromtimestamp(b["time"] / 1000, tz).date(), []).append(b)
    base = {k: snap.get(k) for k in ("symbol", "resolved", "indian", "mcx")}
    out, leans = [], []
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
            sup, res = _levels_at(h1, piv, end, spot, piv_idx=piv_idx)
            vol = sum(b["volume"] or 0 for b in today)
            vwap = (sum((b["high"] + b["low"] + b["close"]) / 3 * (b["volume"] or 0) for b in today) / vol) if vol > 0 else None
            exp = None
            if av:
                pct = 0.75 * av[0]
                exp = {"low": av[1] * (1 - pct / 100), "high": av[1] * (1 + pct / 100), "anchor": av[1], "pct": pct}
            # The lean's price readings, as the panel reads them live.
            dirs = {"opening_range": service.BULL if spot > orng["high"] else service.BEAR if spot < orng["low"] else service.NEUTRAL,
                    "vwap": service.NA if vwap is None else service.BULL if spot > vwap * 1.0005 else service.BEAR if spot < vwap * 0.9995 else service.NEUTRAL}
            i15 = bisect_left(m15_times, t) - 1
            dirs["trend_15m"] = _trend(spot, p15, i15)
            dirs["trend_1h"] = _trend(spot, p1h, end)
            di = bisect_left(d1_days, day) - 1                    # daily closes before today, plus today at spot
            if di >= 49:
                pd = p1d[:di + 2] + [p1d[di + 1] + spot]
                dirs["trend_1d"] = _trend(spot, pd, di + 1)
            else:
                dirs["trend_1d"] = service.NA
            nb = sum(d == service.BULL for d in dirs.values())
            ns = sum(d == service.BEAR for d in dirs.values())
            lean = service.BULL if nb - ns >= 2 else service.BEAR if ns - nb >= 2 else "mixed"
            close = plan._close_ms({"at": t, "indian": base["indian"], "mcx": base["mcx"], "date": day.isoformat()})
            tgt = min(t + 3600_000, close) if (base["indian"] or base["mcx"]) else t + 3600_000
            k = bisect_left(m15_ends, tgt)
            if k < len(m15) and m15[k]["time"] + BAR_MS <= last_ms:
                leans.append({"lean": lean, "dirs": dirs, "move": m15[k]["close"] - spot, "at": t})
            s = dict(base, spot=spot, at=t, lean=lean,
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
                i0 = bisect_left(m15_times, t)
                sc = plan.score(rec, m15[i0:i0 + 100], now=last_ms)
                if sc:
                    out.append((side, p["verdict"], p["rr"], p["fee_r"], sc[0], sc[1], lean))
    period = {"from": m15[0]["time"], "to": m15[-1]["time"], "days": len(by_day), "long": bool(frames)}
    return {"plans": out, "leans": leans, "period": period}


def _long_file(key):
    from research import store
    return store.DIR / f"replay_{key}.pkl"


def build_long(key, snap, log=print):
    """Replay on years of stored history and save it; run by the daily research job."""
    import pickle
    frames = _long_frames(key)
    if not frames:
        return None
    t0 = time.time()
    rows = replay(snap, frames)
    f = _long_file(key)
    f.write_bytes(pickle.dumps(rows))
    log(f"[confirm] {key}: {len(rows['plans'])} plans, {len(rows['leans'])} moments over "
        f"{rows['period']['days']} days in {time.time() - t0:.0f}s")
    return rows


def _history(snap):
    """Years of replay where the research store has them (rebuilt daily), else the last 60 days."""
    import pickle
    sym = snap.get("key") or snap["symbol"]
    with _glock:
        lock = _locks.setdefault(sym, threading.Lock())
    with lock:
        hit = _cache.get(sym)
        if hit and time.time() - hit[0] < CACHE_S:
            return hit[1]
        rows = None
        try:
            f = _long_file(sym)
            if f.exists() and time.time() - f.stat().st_mtime < 3 * 86400:
                rows = pickle.loads(f.read_bytes())
        except Exception:
            rows = None
        if rows is None:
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


def _live(key, side, lo, hi):
    """Your logged plans for this instrument (any of its names), side and R:R band, scored."""
    rows = [r for r in plan._records() if r["kind"] == "user" and r.get("key", r["symbol"]) == key
            and r["side"] == side and lo <= (r.get("rr") or 0) < hi]
    out, bars = [], {}
    for r in rows:
        try:
            if r["symbol"] not in bars:
                bars[r["symbol"]] = plan._candles(r["symbol"])
        except Exception:
            continue
        s = plan.score(r, bars[r["symbol"]])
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
        hist, err = {"plans": [], "leans": []}, str(e)[:160]
    band_lo, band_hi = rr_band(p["rr"])
    sim = [(o, r) for s, _, rr, _, o, r, _ in hist["plans"] if s == side and band_lo <= rr < band_hi]
    live = _live(snap.get("key") or snap["symbol"], side, band_lo, band_hi)
    rows = sim + live
    n = len(rows)
    wins = sum(o == "target" for o, _ in rows)
    won = wins / n if n else None
    avg_r = sum(r for _, r in rows) / n if n else None
    out = {"needed": need, "won": won, "n": n, "rr_band": [band_lo, None if band_hi == float("inf") else band_hi], "n_backtest": len(sim), "n_live": len(live),
           "wins": wins, "stops": sum(o == "stop" for o, _ in rows), "closes": sum(o == "close" for o, _ in rows),
           "avg_r": avg_r, "replayed": len(hist["plans"]), "error": err, "min_n": MIN_N,
           "period": hist.get("period")}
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


# ---------------------------------------------------------------- the lean and the sentiment call, replayed
def _rate(rows):
    n = len(rows)
    hits = sum(rows)
    return {"n": n, "hits": hits, "pct": round(hits / n * 100, 1) if n else None,
            # how far from a coin flip, in standard errors (2+ is worth a look)
            "z": round((hits / n - 0.5) / math.sqrt(0.25 / n), 1) if n else None}


def lean_replay(snap):
    """How the lean's price readings and the sentiment call did over the replayed days."""
    hist = _history(snap)
    leans = [x for x in hist["leans"] if abs(x["move"]) > 1e-12]
    hit = lambda d, m: (d == service.BULL and m > 0) or (d == service.BEAR and m < 0)  # noqa: E731
    out = {"lean": _rate([hit(x["lean"], x["move"]) for x in leans if x["lean"] in (service.BULL, service.BEAR)]),
           "readings": {}, "moments": len(leans), "period": hist.get("period")}
    for k in ("opening_range", "vwap", "trend_15m", "trend_1h", "trend_1d"):
        out["readings"][k] = _rate([hit(x["dirs"][k], x["move"]) for x in leans if x["dirs"].get(k) in (service.BULL, service.BEAR)])
    # The sentiment call: lean of 2+ and a Take plan in the lean's direction.
    want = {"buy": service.BULL, "sell": service.BEAR}
    call = [(o, r) for s, v, _, _, o, r, ln in hist["plans"] if v == "take" and ln == want[s]]
    out["call"] = _summ_r(call)
    # Every plan, split by whether the lean agreed with its side.
    out["plans_by_lean"] = {
        "agrees": _summ_r([(o, r) for s, _, _, _, o, r, ln in hist["plans"] if ln == want[s]]),
        "against": _summ_r([(o, r) for s, _, _, _, o, r, ln in hist["plans"] if ln in (service.BULL, service.BEAR) and ln != want[s]]),
        "mixed": _summ_r([(o, r) for s, _, _, _, o, r, ln in hist["plans"] if ln == "mixed"]),
    }
    # Shown as a call only with 30+ trades and an average profit 2+ standard errors above zero.
    out["shown"] = out["call"]["n"] >= MIN_N and (out["call"]["z"] or 0) >= 2
    try:
        from research import tests as research_tests
        out["research"] = research_tests.for_key(snap.get("key"))
    except Exception:
        out["research"] = None
    if snap.get("fno"):
        from . import chains
        out["chains"] = chains.status().get((snap.get("key") or "").upper())
    return out


def _summ_r(rows):
    n = len(rows)
    if not n:
        return {"n": 0, "won": None, "avg_r": None, "z": None}
    rs = [r for _, r in rows]
    avg = sum(rs) / n
    sd = math.sqrt(sum((r - avg) ** 2 for r in rs) / max(n - 1, 1))
    return {"n": n, "won": round(sum(o == "target" for o, _ in rows) / n * 100, 1), "avg_r": round(avg, 3),
            # average in standard errors: 2+ means unlikely to be luck
            "z": round(avg / (sd / math.sqrt(n)), 1) if sd > 0 and n > 1 else None}
