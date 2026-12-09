"""Bars for backtests.

Backtests need more history than the live pages, so crypto and Yahoo-served
instruments are fetched directly from the same keyless sources the backend
uses (Binance, Yahoo) with paging. Indian instruments go through the Tiyaa
backend (Groww/Upstox), which caps a request at 1000 bars.

Every frame: UTC DatetimeIndex, float columns open/high/low/close/volume,
completed bars only.
"""
import json
import re
from pathlib import Path
import time

import pandas as pd
import requests

from . import TIYAA_URL

BAR = {"5m": "5min", "15m": "15min", "1h": "1h", "4h": "4h", "1d": "1D"}
BINANCE_TF = {"5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d"}
UA = {"User-Agent": "Mozilla/5.0"}
_cache: dict = {}
CACHE_S = 600

CRYPTO_BASES = {"BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT", "LTC", "MATIC", "TRX", "SUI", "TON", "PAXG"}
FX = {"EUR", "USD", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF"}
INDIAN = {"NIFTY", "BANKNIFTY", "SENSEX", "FINNIFTY", "MIDCPNIFTY", "INDIAVIX", "NIFTYIT"}
MCX = {"CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI", "GOLDM", "GOLDPETAL", "SILVERM", "SILVERMIC", "COPPER", "ZINC", "ALUMINIUM", "LEAD", "NICKEL"}


def classify(symbol: str):
    """-> (kind, feed_symbol). kind is binance | yahoo | backend."""
    s = symbol.strip().upper()
    s = re.sub(r"^(DELTA|DELTAIN|DELTAEX|BINANCE|BYBIT|COINBASE):", "", s)
    if s in ("XAUUSD", "XAU", "GOLD"):
        return "binance", "PAXGUSDT"   # spot gold, as the backend does
    m = re.match(r"^([A-Z0-9]+?)[-/]?(USDT|USD)(\.P|\.PERP)?$", s)
    if m and m.group(1) in CRYPTO_BASES:
        return "binance", f"{m.group(1)}USDT"
    if re.match(r"^[A-Z]{6}$", s) and s[:3] in FX and s[3:] in FX:
        return "yahoo", f"{s[3:]}=X" if s.startswith("USD") else f"{s}=X"   # USDJPY -> JPY=X
    if s.startswith(("NSE:", "BSE:", "MCX:")) or s.endswith((".NS", ".BO", ".MCX")) or s in INDIAN or s in MCX:
        return "backend", s
    return "yahoo", s


# Round-trip cost (fees + spread + slippage) as a fraction of price, by market: ONE
# setting used by the planner, the confirmation, the Lab and the research tests.
# Defaults are estimates; set your broker's real figures on the Lab page (saved to
# webui/costs.json, git-ignored) or with POST /api/costs.
COSTS_FILE = Path(__file__).resolve().parent.parent / "costs.json"
FEE_DEFAULTS = {"crypto": 0.0010, "forex": 0.0002, "gold": 0.0003, "india": 0.0005, "mcx": 0.0005, "other": 0.0005}
FEE_LABELS = {"crypto": "Crypto (Delta, Binance)", "forex": "Forex", "gold": "Spot gold (XAUUSD)",
              "india": "NSE / BSE", "mcx": "MCX commodities", "other": "Other"}
DEFAULT_FEE = dict(FEE_DEFAULTS)          # updated in place, so every importer sees changes


def _load_costs():
    try:
        saved = json.loads(COSTS_FILE.read_text())
        DEFAULT_FEE.update({k: float(v) for k, v in saved.items() if k in FEE_DEFAULTS and 0 <= float(v) < 0.05})
    except (OSError, ValueError):
        pass


def costs() -> dict:
    return {k: {"fraction": DEFAULT_FEE[k], "pct": round(DEFAULT_FEE[k] * 100, 4), "label": FEE_LABELS[k],
                "default_pct": FEE_DEFAULTS[k] * 100, "custom": DEFAULT_FEE[k] != FEE_DEFAULTS[k]} for k in FEE_DEFAULTS}


def save_costs(pcts: dict) -> dict:
    """pcts: {market: percent round trip}. Values outside 0-5% are refused."""
    new = {}
    for k, v in pcts.items():
        if k not in FEE_DEFAULTS:
            raise ValueError(f"unknown market {k}")
        f = float(v) / 100
        if not 0 <= f < 0.05:
            raise ValueError(f"{k}: {v}% is outside 0-5%")
        new[k] = f
    DEFAULT_FEE.update(new)
    COSTS_FILE.write_text(json.dumps({k: DEFAULT_FEE[k] for k in FEE_DEFAULTS}, indent=1))
    return costs()


_load_costs()


def market(symbol: str) -> str:
    kind, feed = classify(symbol)
    if feed == "PAXGUSDT":
        return "gold"                      # read from PAX Gold, traded as spot gold
    if kind == "binance":
        return "crypto"
    if feed.endswith("=X"):
        return "forex"
    if kind == "backend":
        s = symbol.strip().upper()
        base = s.split(":")[-1].replace(".MCX", "").rstrip("!").rstrip("0123456789")
        return "mcx" if s.startswith("MCX:") or s.endswith(".MCX") or base in MCX else "india"
    return "other"


def _binance(pair: str, tf: str, bars: int) -> pd.DataFrame:
    rows, end = [], None
    while len(rows) < bars:
        params = {"symbol": pair, "interval": BINANCE_TF[tf], "limit": 1000}
        if end:
            params["endTime"] = end
        r = requests.get("https://api.binance.com/api/v3/klines", params=params, headers=UA, timeout=30)
        r.raise_for_status()
        chunk = r.json()
        if not chunk:
            break
        rows = chunk + rows
        end = chunk[0][0] - 1
        if len(chunk) < 1000:
            break
    df = pd.DataFrame(rows, columns=["t", "open", "high", "low", "close", "volume", "ct", "q", "n", "tb", "tq", "x"])
    df = df.drop_duplicates("t")
    df.index = pd.to_datetime(df["t"], unit="ms", utc=True)
    now_ms = time.time() * 1000
    df = df[df["ct"] < now_ms]   # completed bars only
    return df[["open", "high", "low", "close", "volume"]].astype(float).tail(bars)


def _yahoo(symbol: str, tf: str, bars: int) -> pd.DataFrame:
    interval, rng = {"5m": ("5m", "60d"), "15m": ("15m", "60d"), "1h": ("60m", "2y"),
                     "4h": ("60m", "2y"), "1d": ("1d", "10y")}[tf]
    r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{requests.utils.quote(symbol)}",
                     params={"interval": interval, "range": rng, "includePrePost": "false"}, headers=UA, timeout=30)
    r.raise_for_status()
    res = (r.json().get("chart", {}).get("result") or [None])[0]
    if not res or not res.get("timestamp"):
        raise ValueError(f"Yahoo has no data for {symbol}")
    q = res["indicators"]["quote"][0]
    df = pd.DataFrame({k: q[k] for k in ("open", "high", "low", "close", "volume")},
                      index=pd.to_datetime(res["timestamp"], unit="s", utc=True))
    df = df.dropna(subset=["open", "high", "low", "close"]).astype(float)
    if tf == "4h":
        df = df.resample("4h").agg({"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna(subset=["close"])
    df = df[df.index + pd.Timedelta(BAR[tf]) <= pd.Timestamp.now(tz="UTC")]
    return df.tail(bars)


def _backend(symbol: str, tf: str, bars: int) -> pd.DataFrame:
    r = requests.get(f"{TIYAA_URL}/api/v1/market-data/{requests.utils.quote(symbol)}",
                     params={"timeframe": tf, "limit": min(bars, 1000)}, timeout=120)
    j = r.json()
    if not r.ok or not j.get("data"):
        raise ValueError(j.get("details") or j.get("error") or f"backend HTTP {r.status_code}")
    df = pd.DataFrame(j["data"])
    df.index = pd.to_datetime(df["time"], unit="ms", utc=True)
    return df[["open", "high", "low", "close", "volume"]].astype(float), j.get("source")


def _stored_nse(symbol, tf):
    """NIFTY / BANKNIFTY / SENSEX from the research store (Upstox 15m since 2022), if downloaded."""
    name = symbol.strip().upper().split(":")[-1]
    if tf not in ("15m", "1h", "1d"):
        return None
    try:
        from research import store
        return store.nse_frame(name, tf) if name in store.UPSTOX else None
    except Exception:
        return None


def load(symbol: str, tf: str, bars: int):
    """-> (DataFrame, info dict). Cached for 10 minutes."""
    if tf not in BAR:
        raise ValueError(f"timeframe must be one of {', '.join(BAR)}")
    bars = max(200, min(int(bars), 40000))
    key = (symbol.upper(), tf, bars)
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < CACHE_S:
        return hit[1], hit[2]
    kind, feed = classify(symbol)
    if kind == "binance":
        df, src = _binance(feed, tf, bars), "binance"
    elif kind == "yahoo":
        try:
            df, src = _yahoo(feed, tf, bars), "yahoo"
        except Exception:
            df, src = _backend(symbol, tf, bars)
    else:
        df, src = _backend(symbol, tf, bars)
        long = _stored_nse(symbol, tf)
        if long is not None and len(long) > len(df):   # 5 years of NSE index bars (research store)
            df = pd.concat([long, df[df.index > long.index[-1]]]).iloc[-bars:]
            src = f"upstox history + {src}"
    if len(df) < 100:
        raise ValueError(f"only {len(df)} bars available for {symbol} {tf}")
    info = {"symbol": symbol.upper(), "feed_symbol": feed, "source": src, "timeframe": tf, "bars": len(df),
            "from": df.index[0].isoformat(), "to": df.index[-1].isoformat(),
            "capped": kind == "backend" and bars > 1000}
    _cache[key] = (time.time(), df, info)
    return df, info
