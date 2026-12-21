"""TWS Scalping (UT Bot) on the instrument the trader has open, on 5m to 1d.

For each timeframe, from COMPLETED bars of the same feed the chart shows (the
backend: Delta for BTCUSD.P, Groww for NSE, Upstox for MCX, Yahoo for forex,
PAX Gold for XAUUSD):

    signal   BUY / SELL when the last completed bar is a flip, else HOLD
    side     which side the indicator is on, since when and from what price
    stop     the trailing-stop line now (it moves after every close)
    ref_2r   2R from the signal's close: a reference only, the indicator has no target
    measured the same rules on this instrument's past bars, after costs (Strategy Lab)

Measurements are slow (up to 20,000 bars), so they are computed in the
background, kept for a day in tws/measured.json (git-ignored) and shown when ready.
"""
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import requests

from lab import TIYAA_URL, data as labdata, registry, utbot
from sentiment import service as sent_service

HERE = Path(__file__).resolve().parent
MEASURED = HERE / "measured.json"
FRAMES = ["5m", "15m", "1h", "4h", "1d"]
TF_MS = {"5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000}
LIVE_BARS = 600
MEASURE_BARS = 20000
MEASURE_TTL = 24 * 3600
IST = sent_service.IST

_bars_cache: dict = {}
_mlock = threading.Lock()
_measuring: set = set()


def session(symbol: str):
    """-> (kind, tz, open (h, m), close (h, m)) for the instrument's trading day."""
    kind, feed = labdata.classify(symbol)
    m = labdata.market(symbol)
    if m == "mcx":
        return "mcx", IST, (9, 0), (23, 30)
    if m == "india":
        return "nse", IST, (9, 15), (15, 30)
    return "24h", timezone.utc, (0, 0), (24, 0)


def _in_session(df: pd.DataFrame, symbol: str, tf: str) -> pd.DataFrame:
    """NSE and MCX feeds can carry flat bars after the close; keep the session's bars only."""
    kind, tz, (oh, om), (ch, cm) = session(symbol)
    if kind == "24h" or tf in ("1d",) or not len(df):
        return df
    loc = df.index.tz_convert(tz)
    mins = loc.hour * 60 + loc.minute
    return df[(loc.weekday < 5) & (mins >= oh * 60 + om) & (mins < ch * 60 + cm)]


def live_bars(symbol: str, tf: str, limit: int = LIVE_BARS) -> pd.DataFrame:
    """Completed bars from the backend (the chart's own feed). Cached briefly."""
    key = (symbol, tf, limit)
    hit = _bars_cache.get(key)
    ttl = 20 if tf == "5m" else 45
    if hit and time.time() - hit[0] < ttl:
        return hit[1], hit[2]
    if tf in ("1h", "4h") and session(symbol)[0] == "nse":
        df, src = _nse_hours(symbol, tf)
        _bars_cache[key] = (time.time(), df, src)
        return df, src
    r = requests.get(f"{TIYAA_URL}/api/v1/market-data/{requests.utils.quote(symbol)}",
                     params={"timeframe": tf, "limit": limit}, timeout=120)
    j = r.json() if r.content else {}
    if not r.ok or not j.get("data"):
        raise ValueError(j.get("details") or j.get("error") or f"no {tf} data for {symbol}")
    df = pd.DataFrame(j["data"])
    df.index = pd.to_datetime(df["time"], unit="ms", utc=True)
    df = df[["open", "high", "low", "close", "volume"]].astype(float)
    df = df[~df.index.duplicated(keep="last")].sort_index()
    df = _in_session(df, symbol, tf)
    if tf == "1d" and session(symbol)[0] != "24h":
        # The backend's NSE/MCX daily feed can lag a session: build the missing day from 15m bars.
        from sentiment.trend import _with_today
        m15, _ = live_bars(symbol, "15m", 200)
        df = _with_today(df, m15, symbol)
    now = pd.Timestamp.now(tz="UTC")
    if len(df) and df.index[-1] + pd.Timedelta(milliseconds=TF_MS[tf]) > now and tf != "1d":
        df = df.iloc[:-1]                                  # the bar still forming
    elif tf == "1d" and len(df):
        kind, tz, _, (ch, cm) = session(symbol)
        day = df.index[-1].tz_convert(tz).normalize()
        if kind != "24h" and day + timedelta(hours=ch, minutes=cm) > now:
            df = df.iloc[:-1]
        elif kind == "24h" and df.index[-1] + pd.Timedelta(days=1) > now:
            df = df.iloc[:-1]
    src = j.get("source")
    _bars_cache[key] = (time.time(), df, src)
    return df, src


def _nse_hours(symbol: str, tf: str):
    """NSE 1h / 4h bars as TradingView draws them: from 09:15 (09:15, 10:15 ... and 09:15, 13:15),
    built from the session's 15m bars. Groww's own hourly bars start on the clock hour and
    fold the post-close price into the last one. A bar counts as complete at its end or at
    the 15:30 close, whichever is first."""
    m15, src = live_bars(symbol, "15m", 1000)
    loc = m15.tz_convert(IST)
    rule = "1h" if tf == "1h" else "4h"
    g = loc.resample(rule, origin="start_day", offset="9h15min", label="left", closed="left").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna()
    # How many 15m bars each hour should hold; a bin missing its last bar is still forming.
    now = pd.Timestamp.now(tz=IST)
    ends = [min(t + pd.Timedelta(rule), t.normalize() + pd.Timedelta(hours=15, minutes=30)) for t in g.index]
    keep = [e <= now for e in ends]
    g = g[keep]
    g.index = g.index.tz_convert("UTC")
    return g, f"{src} 15m, 09:15-anchored"


def frame(symbol: str, tf: str, key: float = 1.0, atr: int = 10) -> dict:
    df, src = live_bars(symbol, tf)
    if len(df) < atr + 5:
        return {"timeframe": tf, "error": f"only {len(df)} completed bars"}
    st = utbot.state(df, key, atr)
    i = len(st) - 1
    flips = st.index[(st["buy"] | st["sell"])]
    last_flip = flips[-1] if len(flips) else None
    bull = bool(st["bull"].iloc[-1])
    side = "long" if bull else "short"
    close = float(df["close"].iloc[-1])
    ln = float(st["line"].iloc[-1])
    fresh = bool(st["buy"].iloc[-1] or st["sell"].iloc[-1])
    bar_end = df.index[-1] + pd.Timedelta(milliseconds=TF_MS[tf])
    age_h = (pd.Timestamp.now(tz="UTC") - bar_end).total_seconds() / 3600
    # Intraday bars more than 20 hours old: the feed is behind (or the market has been shut).
    lag = tf != "1d" and age_h > 20
    out = {"timeframe": tf, "source": src, "bar_time": int(df.index[-1].timestamp() * 1000), "lagging": lag,
           "close": close, "side": side, "stop": ln, "signal": "HOLD",
           "stop_pct": abs(close - ln) / close * 100 if close else None}
    if last_flip is not None:
        j = st.index.get_loc(last_flip)
        fc = float(df["close"].iloc[j])
        fs = float(st["line"].iloc[j])
        out.update({"since_bars": int(i - j), "since_time": int(last_flip.timestamp() * 1000), "since_price": fc,
                    "since_stop": fs, "since_2r": fc + (2 if bull else -2) * abs(fc - fs),
                    "open_r": ((close - fc) if bull else (fc - close)) / abs(fc - float(st["line"].iloc[j]))
                    if abs(fc - float(st["line"].iloc[j])) > 0 else None})
    if fresh:
        risk = abs(close - ln)
        out.update({"signal": "BUY" if bull else "SELL", "entry": close,
                    "ref_2r": close + (2 * risk if bull else -2 * risk)})
    return out


# ---------------------------------------------------------------- measurements
def _load_measured() -> dict:
    try:
        return json.loads(MEASURED.read_text())
    except (OSError, ValueError):
        return {}


def _measure(symbol: str, tf: str):
    k = f"{symbol}|{tf}"
    try:
        r = registry.run("tws_scalping", symbol, tf, MEASURE_BARS, None, None, log=False)
        res = {"at": time.time(), "n": r["all"].get("n", 0), "avg_net": r["all"].get("avg_net"),
               "win_pct": r["all"].get("win_pct"), "total_net": r["all"].get("total_net"),
               "first": r["first"].get("avg_net"), "recent": r["recent"].get("avg_net"),
               "verdict": r["verdict"]["code"], "verdict_text": r["verdict"]["text"],
               "bars": r["data"]["bars"], "from": r["data"]["from"], "source": r["data"]["source"],
               "fee_pct": round(r["fee"] * 100, 4), "avg_gross": r["all"].get("avg_gross"), "fee_r": r["all"].get("fee_r"),
               "ci_low": r["all"].get("ci_low"), "ci_high": r["all"].get("ci_high"),
               "p_random_beats": r.get("p_random_beats")}
    except Exception as e:
        res = {"at": time.time(), "error": str(e).splitlines()[0][:200]}
    with _mlock:
        m = _load_measured()
        m[k] = res
        MEASURED.write_text(json.dumps(m, indent=1))
        _measuring.discard(k)


def measured(symbol: str, tfs: list | None = None) -> dict:
    """What is known now; anything missing or older than a day is (re)measured in the background."""
    m = _load_measured()
    out = {}
    for tf in tfs or FRAMES:
        k = f"{symbol}|{tf}"
        v = m.get(k)
        stale = not v or time.time() - v.get("at", 0) > MEASURE_TTL or (v.get("error") and time.time() - v["at"] > 3600)
        if stale:
            with _mlock:
                if k not in _measuring:
                    _measuring.add(k)
                    threading.Thread(target=_measure, args=(symbol, tf), daemon=True, name=f"tws-measure-{k}").start()
        out[tf] = dict(v, measuring=stale) if v else {"measuring": True}
    return out


# ---------------------------------------------------------------- the board
def board(symbol: str, measure: bool = True, tfs: list | None = None) -> dict:
    symbol = symbol.strip().upper()
    kind, feed = labdata.classify(symbol)
    market = labdata.market(symbol)
    frames = []
    for tf in tfs or FRAMES:
        try:
            frames.append(frame(symbol, tf))
        except Exception as e:
            frames.append({"timeframe": tf, "error": str(e).splitlines()[0][:200]})
    proxy = None
    if feed == "PAXGUSDT":
        proxy = ("XAUUSD is read from PAX Gold (PAXG/USDT on Binance), a token that tracks the gold price. "
                 "It trades at weekends when spot gold is closed, and its price can differ slightly from your broker's.")
    return {"symbol": symbol, "market": market, "lab_feed": feed, "frames": frames, "measured": measured(symbol, tfs) if measure else None,
            "proxy": proxy, "fee_pct": round(labdata.DEFAULT_FEE[market] * 100, 4),
            "params": dict(utbot.DEFAULTS), "at": int(time.time() * 1000)}
