"""Market sentiment and the range to trade, for any instrument.

Each reading is shown on its own, with the direction traders conventionally
read into it. The overall lean is only a count of those directions: it
describes the current picture and is NOT a forecast. Every snapshot is logged
(tracker.py) and later scored against what price actually did, so how much the
lean is worth is measured, not assumed.

NSE/BSE F&O instruments get option-chain readings (OI build-up, PCR, futures
build-up, walls, ATM straddle). Everything else gets the price readings and an
ATR-based expected range.

All data comes from the Tiyaa backend (Groww live for NSE/BSE when configured).
"""
import math
import time
from datetime import datetime, timedelta, timezone

import requests

from lab import TIYAA_URL

IST = timezone(timedelta(hours=5, minutes=30))
BULL, BEAR, NEUTRAL, NA = "bullish", "bearish", "neutral", "n/a"
INDIAN_INDEX = {"NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "NIFTYIT"}


def _get(path, timeout=60, **params):
    r = requests.get(f"{TIYAA_URL}/api/v1/{path}", params=params, timeout=timeout)
    try:
        j = r.json()
    except ValueError:
        j = {}
    return r.status_code, j


def _reading(key, name, direction, value, how):
    return {"key": key, "name": name, "direction": direction, "value": value, "how": how}


INDIAN_RESOLVED = {"^NSEI", "^NSEBANK", "^BSESN", "^CNXFIN", "^CNXIT", "^NSEMDCP50", "^INDIAVIX"}


def is_indian(symbol: str, resolved: str | None) -> bool:
    """NSE/BSE instruments (MCX is handled as a separate market)."""
    s = symbol.upper()
    return (s in INDIAN_INDEX or s.startswith(("NSE:", "BSE:")) or s.endswith((".NS", ".BO"))
            or bool(resolved and (resolved in INDIAN_RESOLVED or resolved.endswith((".NS", ".BO")))))


_traded = {}          # (exchange, date) -> (bool, checked at)


def traded_today(exchange="nse", now=None) -> bool:
    """Is the exchange trading today? Read from the data itself, so no holiday list to keep:
    20 minutes into the session the day's first bars must exist (NIFTY for NSE, CRUDEOIL for
    MCX). Until then, or if the check fails, a weekday counts as a trading day. A 'no' is
    re-checked every 30 minutes (MCX opens only in the evening on some NSE holidays)."""
    n = (now or datetime.now(IST)).astimezone(IST)
    if n.weekday() >= 5:
        return False
    start = 9 * 60 + 15 if exchange == "nse" else 9 * 60
    if n.hour * 60 + n.minute < start + 20:
        return True
    key = (exchange, n.date())
    hit = _traded.get(key)
    if hit and (hit[0] or time.time() - hit[1] < 1800):
        return hit[0]
    try:
        code, md = _get(f"market-data/{'NIFTY' if exchange == 'nse' else 'CRUDEOIL'}", timeout=30, timeframe="15m", limit=5)
        bars = md.get("data") or [] if code == 200 else []
        if not bars:
            return True
        last = datetime.fromtimestamp(bars[-1]["time"] / 1000, IST).date()
        ok = last == n.date()
    except Exception:
        return True
    _traded[key] = (ok, time.time())
    return ok


def nse_session_state(now=None):
    n = (now or datetime.now(IST)).astimezone(IST)
    if n.weekday() >= 5:
        return "closed"
    m = n.hour * 60 + n.minute
    if m < 9 * 60 + 15:
        return "pre-open"
    if not traded_today("nse", n):
        return "holiday"
    if m < 15 * 60 + 30:
        return "open"
    return "closed"


def _fmt(v, d=None):
    if v is None:
        return "—"
    if d is None:   # prices: more decimals for small numbers (forex)
        d = 2 if abs(v) >= 100 else 4 if abs(v) >= 10 else 5
    return f"{v:,.{d}f}"


def _big(v):
    """Open interest the way Indian traders read it: lakh and crore."""
    if v is None:
        return "—"
    a, sg = abs(v), ("+" if v >= 0 else "-")
    if a >= 1e7:
        return f"{sg}{a / 1e7:.2f} Cr"
    if a >= 1e5:
        return f"{sg}{a / 1e5:.2f} L"
    return f"{sg}{a:,.0f}"


def build(symbol: str) -> dict:
    symbol = symbol.strip().upper()
    t0 = time.time()
    code, ins = _get(f"insight/{requests.utils.quote(symbol)}", tf="1h")
    if code != 200 or not ins.get("success"):
        raise ValueError(ins.get("details") or ins.get("error") or f"no data for {symbol}")
    frames, resolved = ins["frames"], ins.get("resolved")
    indian = is_indian(symbol, resolved)

    code, fno = _get(f"fno/{requests.utils.quote(symbol)}", timeout=180, strikes=10)
    has_fno = code == 200 and fno.get("available") is True
    quote = None
    if indian:
        c, q = _get(f"quote/{requests.utils.quote(symbol)}", timeout=20)
        quote = q if c == 200 and q.get("available") else None

    c, md = _get(f"market-data/{requests.utils.quote(symbol)}", timeframe="5m", limit=400)
    bars = md.get("data") or [] if c == 200 else []
    last5 = bars[-1]["close"] if bars else None
    spot = (quote or {}).get("ltp") or (fno.get("spot") if has_fno else None) or last5 or frames.get("1h", {}).get("close")
    daily = frames.get("1d") or {}

    readings = []

    # ---- option chain and futures (NSE/BSE F&O only) ----------------------
    if has_fno:
        b, s = fno.get("brief") or {}, fno.get("summary") or {}
        lean = b.get("lean")
        pe_add, ce_add = b.get("near_pe_oi_change"), b.get("near_ce_oi_change")
        readings.append(_reading(
            "oi_buildup", "Option writing near the money",
            BULL if lean == "put-heavy" else BEAR if lean == "call-heavy" else NEUTRAL if lean else NA,
            f"puts {_big(pe_add)} vs calls {_big(ce_add)} OI today "
            f"({lean or 'unavailable'})",
            "Put writers adding more than call writers is read as support building (bullish); the reverse as a ceiling (bearish)."))
        npcr = b.get("near_pcr")
        readings.append(_reading(
            "pcr", "Put-call ratio near the money",
            NA if npcr is None else BULL if npcr >= 1.2 else BEAR if npcr <= 0.8 else NEUTRAL,
            f"{_fmt(npcr, 2)} near the money, {_fmt(s.get('pcr'), 2)} overall",
            "Above 1.2 is read as put writers confident of support (bullish), below 0.8 as call writers capping it (bearish)."))
        fut = (fno.get("futures") or [None])[0]
        bu = (fut or {}).get("buildup")
        readings.append(_reading(
            "futures", "Futures build-up",
            BULL if bu in ("long build-up", "short covering") else BEAR if bu in ("short build-up", "long unwinding") else NA if not bu else NEUTRAL,
            f"{bu or 'unavailable'} (price {_fmt((fut or {}).get('change_pct'), 2)}%, OI {_fmt((fut or {}).get('oi_change_pct'), 2)}%)" if fut else "unavailable",
            "Price up with OI up = long build-up, price up with OI down = short covering (both bullish); the mirror images are bearish."))

    # ---- India VIX (Indian instruments) ----------------------------------
    if indian:
        c, vix = _get("quote/INDIAVIX", timeout=20)
        if c == 200 and vix.get("available"):
            ch = vix.get("change_pct") or 0
            readings.append(_reading(
                "vix", "India VIX", BULL if ch <= -2 else BEAR if ch >= 2 else NEUTRAL,
                f"{_fmt(vix.get('ltp'), 2)} ({'+' if ch >= 0 else ''}{ch:.2f}% today)",
                "Falling VIX (fear easing) is read as bullish, rising VIX as bearish; under 2% either way is neutral."))

    # ---- today's session: opening range and VWAP ---------------------------
    today, orng, vwap, day_hi, day_lo = [], None, None, None, None
    mcx = bool(resolved and resolved.endswith(".MCX"))
    if bars:
        if indian or mcx:
            d = datetime.fromtimestamp(bars[-1]["time"] / 1000, IST).date()
            today = [x for x in bars if datetime.fromtimestamp(x["time"] / 1000, IST).date() == d]
            cut = "09:15" if mcx else "09:30"
            first = [x for x in today if datetime.fromtimestamp(x["time"] / 1000, IST).strftime("%H:%M") < cut]
            label = "Opening range (09:00-09:15)" if mcx else "Opening range (09:15-09:30)"
        else:
            d = datetime.fromtimestamp(bars[-1]["time"] / 1000, timezone.utc).date()
            today = [x for x in bars if datetime.fromtimestamp(x["time"] / 1000, timezone.utc).date() == d]
            first = today[:3]
            label = "Opening range (first 15 min, UTC day)"
        if today:
            day_hi, day_lo = max(x["high"] for x in today), min(x["low"] for x in today)
        if len(first) >= 3 and len(today) > 3:
            oh, ol = max(x["high"] for x in first), min(x["low"] for x in first)
            orng = {"high": oh, "low": ol}
            readings.append(_reading(
                "opening_range", label, BULL if spot > oh else BEAR if spot < ol else NEUTRAL,
                f"price {_fmt(spot)} vs range {_fmt(ol)}-{_fmt(oh)}",
                "Holding above the first 15 minutes' high is read as buyers in control, below its low as sellers."))
        vol = sum(x.get("volume") or 0 for x in today)
        if vol > 0:
            vwap = sum((x["high"] + x["low"] + x["close"]) / 3 * (x.get("volume") or 0) for x in today) / vol
            readings.append(_reading(
                "vwap", "Price vs VWAP", BULL if spot > vwap * 1.0005 else BEAR if spot < vwap * 0.9995 else NEUTRAL,
                f"price {_fmt(spot)} vs VWAP {_fmt(vwap)}",
                "Above the day's volume-weighted average price is read as buyers in control."))
        elif today:
            readings.append(_reading("vwap", "Price vs VWAP", NA, "no traded volume in this feed (indices and forex have none)",
                                     "VWAP needs traded volume."))

    # ---- trend on three timeframes -----------------------------------------
    for tf, nm in (("15m", "Trend, 15 min"), ("1h", "Trend, 1 hour"), ("1d", "Trend, daily")):
        f = frames.get(tf) or {}
        lab = (f.get("trend") or {}).get("label")
        readings.append(_reading(
            f"trend_{tf}", nm, BULL if lab == "up" else BEAR if lab == "down" else NEUTRAL if lab else NA,
            f"{lab or 'unavailable'}" + (f", RSI {f['momentum']['rsi']}" if f.get("momentum", {}).get("rsi") is not None else ""),
            "Price above a rising 20 and 50 average is an uptrend, below falling ones a downtrend."))

    # ---- overall lean ----------------------------------------------------------
    nb = sum(r["direction"] == BULL for r in readings)
    ns = sum(r["direction"] == BEAR for r in readings)
    nn = sum(r["direction"] == NEUTRAL for r in readings)
    lean = BULL if nb - ns >= 2 else BEAR if ns - nb >= 2 else "mixed"

    # ---- range to trade ----------------------------------------------------------
    prev_close = (quote or {}).get("prev_close")
    if prev_close is None:
        c, dd = _get(f"market-data/{requests.utils.quote(symbol)}", timeframe="1d", limit=5)
        dbars = dd.get("data") or [] if c == 200 else []
        if dbars:
            today_d = datetime.fromtimestamp(bars[-1]["time"] / 1000, timezone.utc).date() if bars else None
            prior = [x for x in dbars if datetime.fromtimestamp(x["time"] / 1000, timezone.utc).date() != today_d]
            prev_close = prior[-1]["close"] if prior else None
    anchor = prev_close or spot
    moves = []
    if has_fno:
        s = fno.get("summary") or {}
        em, dte = s.get("expected_move_pct"), fno.get("days_to_expiry")
        if em and dte is not None:
            moves.append({"source": "ATM straddle", "pct": em / math.sqrt(max(dte, 1)),
                          "detail": f"straddle {_fmt(s.get('atm_straddle'), 2)} prices {em:.2f}% to expiry in {dte:.1f} days; per day ≈ /√days"})
    if indian:
        vx = next((r for r in readings if r["key"] == "vix"), None)
        if vx:
            v = float(vx["value"].split(" ")[0].replace(",", ""))
            moves.append({"source": "India VIX", "pct": v / math.sqrt(365), "detail": f"VIX {v:.2f} / √365"})
    atr_pct = (daily.get("volatility") or {}).get("atr_pct")
    if atr_pct:
        moves.append({"source": "Daily ATR", "pct": 0.75 * float(atr_pct),
                      "detail": f"3/4 of the 14-day average daily range ({float(atr_pct):.2f}%) either side"})
    move = moves[0] if moves else None
    exp = None
    if move and anchor:
        exp = {"low": anchor * (1 - move["pct"] / 100), "high": anchor * (1 + move["pct"] / 100),
               "pct": move["pct"], "source": move["source"], "anchor": anchor}

    levels = (frames.get("1h") or {}).get("levels") or {}
    sup = [x["price"] for x in levels.get("support", []) if x["price"] < spot] if spot else []
    res = [x["price"] for x in levels.get("resistance", []) if x["price"] > spot] if spot else []
    walls = None
    if has_fno:
        b = fno.get("brief") or {}
        walls = {"support": (b.get("support") or {}).get("strike"), "resistance": (b.get("resistance") or {}).get("strike"),
                 "max_pain": (fno.get("summary") or {}).get("max_pain")}
    lo_src, hi_src = None, None
    if walls and walls["support"] and walls["resistance"] and walls["support"] < walls["resistance"]:
        lo, hi, lo_src, hi_src = walls["support"], walls["resistance"], "put-OI wall", "call-OI wall"
    else:
        lo = max(sup) if sup else (exp or {}).get("low")
        hi = min(res) if res else (exp or {}).get("high")
        lo_src = "nearest 1h support" if sup else "expected low"
        hi_src = "nearest 1h resistance" if res else "expected high"
    # Keep the range inside what the market expects for the day: a wall beyond
    # the expected move is noted but is not where today's trading happens.
    if exp and lo and hi:
        if hi > exp["high"]:
            hi, hi_src = exp["high"], f"expected high ({hi_src} at {_fmt(hi)} is beyond it)"
        if lo < exp["low"]:
            lo, lo_src = exp["low"], f"expected low ({lo_src} at {_fmt(lo)} is beyond it)"
    play = None
    if lo and hi and spot and hi > lo:
        pos = (spot - lo) / (hi - lo)
        where = ("below the range" if pos < 0 else "above the range" if pos > 1 else
                 "near the bottom" if pos < 0.25 else "near the top" if pos > 0.75 else "mid-range")
        play = {"low": lo, "high": hi, "low_source": lo_src, "high_source": hi_src, "position": pos, "where": where}

    return {
        # key: one name per instrument (GOLDM, MCX:GOLDM and GOLDM1! are all GOLDM.MCX),
        # so every log and record about it is kept together.
        "symbol": symbol, "key": (ins.get("canonical") or symbol).upper(), "canonical": ins.get("canonical"),
        "resolved": resolved, "spot": spot,
        "indian": indian, "mcx": mcx, "fno": has_fno, "session": nse_session_state() if indian else "MCX" if mcx else "24h",
        "expiry": fno.get("expiry") if has_fno else None, "live": bool(fno.get("live")) if has_fno else None,
        "readings": readings, "lean": lean, "counts": {"bullish": nb, "bearish": ns, "neutral": nn},
        "range": {"expected": exp, "moves": moves, "play": play, "walls": walls, "opening_range": orng,
                  "vwap": vwap, "day_high": day_hi, "day_low": day_lo, "prev_close": prev_close,
                  "supports": sorted(sup, reverse=True)[:3], "resistances": sorted(res)[:3]},
        "at": int(time.time() * 1000), "seconds": round(time.time() - t0, 1),
    }
