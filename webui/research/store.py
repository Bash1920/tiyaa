"""Long price and derivatives history for crypto and gold, kept on disk.

Free sources, checked 9 Dec 2026:
    Binance spot klines      BTCUSDT since Aug 2017, ETHUSDT since Aug 2017, PAXGUSDT
                             (gold, tracks spot within ~0.1%) since Aug 2020
    Binance futures funding  BTCUSDT, ETHUSDT every 8h since 2019-2020
    data.binance.vision      BTCUSDT open interest and long/short ratios, 5-minute,
                             since Sept 2020 (one file per day)
    Upstox v3 candles        NIFTY, BANKNIFTY, SENSEX 15-minute bars since Jan 2022
                             (free, no login; 28 days per request)

Downloaded once, then topped up: each update only fetches what is newer than
the last stored bar. Files: webui/research/data/<NAME>.pkl (git-ignored).
Every frame has a UTC DatetimeIndex (bar open time) and only completed bars.
"""
import io
import time
import zipfile
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import requests

DIR = Path(__file__).resolve().parent / "data"
UA = {"User-Agent": "Mozilla/5.0"}
SPOT = {"BTCUSDT": "2017-08-01", "ETHUSDT": "2017-08-01", "PAXGUSDT": "2020-08-01",
        "SOLUSDT": "2020-08-11", "XRPUSDT": "2018-05-04"}
TFS = ("15m", "1h", "4h", "1d")
TF_MS = {"15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000}
FUNDING = ("BTCUSDT", "ETHUSDT")
METRICS = ("BTCUSDT",)
METRICS_FROM = date(2020, 9, 1)


def _path(name):
    return DIR / f"{name}.pkl"


def load(name) -> pd.DataFrame | None:
    p = _path(name)
    return pd.read_pickle(p) if p.exists() else None


def _save(name, df):
    DIR.mkdir(exist_ok=True)
    tmp = _path(name).with_suffix(".tmp")
    df.to_pickle(tmp)
    tmp.replace(_path(name))


def _get(url, params=None, tries=4):
    for k in range(tries):
        try:
            r = requests.get(url, params=params, headers=UA, timeout=30)
            if r.status_code in (418, 429):            # rate limited: back off
                time.sleep(5 * (k + 1))
                continue
            return r
        except requests.RequestException:
            if k == tries - 1:
                raise
            time.sleep(2 * (k + 1))
    return r


# ---------------------------------------------------------------- spot candles
def update_klines(pair, tf, log=print):
    """Fetch everything after the last stored bar (or from the start) and save."""
    name = f"{pair}_{tf}"
    old = load(name)
    start = int(old.index[-1].value // 1_000_000) + TF_MS[tf] if old is not None and len(old) else \
        int(pd.Timestamp(SPOT[pair], tz="UTC").value // 1_000_000)
    rows = []
    now = int(time.time() * 1000)
    while start < now:
        r = _get("https://api.binance.com/api/v3/klines",
                 {"symbol": pair, "interval": tf, "startTime": start, "limit": 1000})
        r.raise_for_status()
        chunk = r.json()
        if not chunk:
            break
        rows += chunk
        start = chunk[-1][0] + TF_MS[tf]
        if len(chunk) < 1000:
            break
    new = pd.DataFrame(rows, columns=["t", "open", "high", "low", "close", "volume", "ct", "q", "n", "tb", "tq", "x"])
    new = new[new["ct"] < now]                                  # completed bars only
    new.index = pd.to_datetime(new["t"], unit="ms", utc=True)
    new = new[["open", "high", "low", "close", "volume"]].astype(float)
    df = pd.concat([old, new]) if old is not None else new
    df = df[~df.index.duplicated(keep="last")].sort_index()
    _save(name, df)
    log(f"[store] {name}: +{len(new)} bars, {len(df)} total, {df.index[0].date()} -> {df.index[-1]}")
    return df


# ---------------------------------------------------------------- funding
def update_funding(pair, log=print):
    name = f"{pair}_funding"
    old = load(name)
    start = int(old.index[-1].value // 1_000_000) + 1 if old is not None and len(old) else 1546300800000   # 2019-01-01
    rows = []
    while True:
        r = _get("https://fapi.binance.com/fapi/v1/fundingRate", {"symbol": pair, "startTime": start, "limit": 1000})
        r.raise_for_status()
        chunk = r.json()
        if not chunk:
            break
        rows += chunk
        start = chunk[-1]["fundingTime"] + 1
        if len(chunk) < 1000:
            break
    new = pd.DataFrame(rows)
    if len(new):
        new.index = pd.to_datetime(new["fundingTime"], unit="ms", utc=True)
        new = new[["fundingRate"]].astype(float).rename(columns={"fundingRate": "rate"})
    df = pd.concat([old, new]) if old is not None and len(new) else (new if old is None else old)
    df = df[~df.index.duplicated(keep="last")].sort_index()
    _save(name, df)
    log(f"[store] {name}: +{len(new)} rows, {len(df)} total")
    return df


# ---------------------------------------------------------------- open interest, long/short (daily files)
def update_metrics(pair, log=print, max_days=None):
    name = f"{pair}_metrics"
    old = load(name)
    day = (old.index[-1].date() + timedelta(days=1)) if old is not None and len(old) else METRICS_FROM
    last = date.today() - timedelta(days=1)
    frames, n = [], 0
    while day <= last and (max_days is None or n < max_days):
        url = f"https://data.binance.vision/data/futures/um/daily/metrics/{pair}/{pair}-metrics-{day.isoformat()}.zip"
        r = _get(url)
        if r.status_code == 200:
            with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                f = pd.read_csv(z.open(z.namelist()[0]))
            frames.append(f)
        day += timedelta(days=1)
        n += 1
    if frames:
        new = pd.concat(frames)
        new.index = pd.to_datetime(new["create_time"], utc=True)
        keep = [c for c in ("sum_open_interest", "sum_open_interest_value", "count_toptrader_long_short_ratio",
                            "sum_toptrader_long_short_ratio", "count_long_short_ratio", "sum_taker_long_short_vol_ratio")
                if c in new.columns]
        new = new[keep].astype(float)
        df = pd.concat([old, new]) if old is not None else new
        df = df[~df.index.duplicated(keep="last")].sort_index()
        _save(name, df)
        log(f"[store] {name}: +{len(new)} rows from {n} days, {len(df)} total, to {df.index[-1]}")
        return df
    log(f"[store] {name}: nothing new")
    return old


# ---------------------------------------------------------------- NSE / BSE indices (Upstox)
UPSTOX = {"NIFTY": "NSE_INDEX|Nifty 50", "BANKNIFTY": "NSE_INDEX|Nifty Bank", "SENSEX": "BSE_INDEX|SENSEX"}
UPSTOX_FROM = date(2022, 1, 1)


def update_upstox(name, log=print):
    """15-minute bars (bar open times, IST session) since Jan 2022, topped up from the last stored day."""
    key = UPSTOX[name]
    old = load(f"{name}_15m")
    start = (old.index[-1].tz_convert("Asia/Kolkata").date() + timedelta(days=1)) if old is not None and len(old) else UPSTOX_FROM
    end = date.today() - timedelta(days=1)          # completed sessions only
    rows = []
    a = start
    while a <= end:
        b = min(a + timedelta(days=27), end)
        r = _get(f"https://api.upstox.com/v3/historical-candle/{requests.utils.quote(key, safe='')}/minutes/15/{b}/{a}")
        r.raise_for_status()
        rows += r.json().get("data", {}).get("candles", [])
        a = b + timedelta(days=1)
    if rows:
        new = pd.DataFrame([x[:6] for x in rows], columns=["t", "open", "high", "low", "close", "volume"])
        new.index = pd.to_datetime(new["t"]).dt.tz_convert("UTC")
        new = new[["open", "high", "low", "close", "volume"]].astype(float)
        df = pd.concat([old, new]) if old is not None else new
        df = df[~df.index.duplicated(keep="last")].sort_index()
        _save(f"{name}_15m", df)
        log(f"[store] {name}_15m: +{len(new)} bars, {len(df)} total, {df.index[0].date()} -> {df.index[-1]}")
        return df
    log(f"[store] {name}_15m: nothing new")
    return old


def nse_frame(name, tf):
    """NSE bars built from the stored 15m: 1h bars start 09:15, 10:15 ... (as the exchange's)."""
    df = load(f"{name}_15m")
    if df is None or tf == "15m":
        return df
    loc = df.tz_convert("Asia/Kolkata")
    rule = {"1h": "60min", "1d": "1D"}[tf]
    agg = loc.resample(rule, offset="15min" if tf == "1h" else None, origin="start_day").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna()
    return agg.tz_convert("UTC")


def update_all(log=print, metrics=True):
    for name in UPSTOX:
        try:
            update_upstox(name, log)
        except Exception as e:
            log(f"[store] {name}: {e.__class__.__name__}: {e}")
    for pair in SPOT:
        for tf in TFS:
            try:
                update_klines(pair, tf, log)
            except Exception as e:
                log(f"[store] {pair} {tf}: {e.__class__.__name__}: {e}")
    for pair in FUNDING:
        try:
            update_funding(pair, log)
        except Exception as e:
            log(f"[store] {pair} funding: {e.__class__.__name__}: {e}")
    if metrics:
        for pair in METRICS:
            try:
                update_metrics(pair, log)
            except Exception as e:
                log(f"[store] {pair} metrics: {e.__class__.__name__}: {e}")


def status():
    out = {}
    for p in sorted(DIR.glob("*.pkl")) if DIR.exists() else []:
        df = pd.read_pickle(p)
        out[p.stem] = {"rows": len(df), "from": df.index[0].isoformat() if len(df) else None,
                       "to": df.index[-1].isoformat() if len(df) else None}
    return out


if __name__ == "__main__":
    update_all()
