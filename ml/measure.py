#!/usr/bin/env python3
"""Head-to-head engine measurement.

Rebuilds the harness that produced TRADING-CHECKLIST.md (`matrix.py`, deleted
with the rules engine) so a new engine can be judged on the same terms as the
ones already in the table.

    python3 ml/measure.py --engines crt,rules --timeframes 4h,1d

METHOD — deliberately identical to the existing table so the numbers compare
    - N bars per instrument/timeframe pair (default 1000)
    - the ENGINE's own entry, stop and target. Not a fixed ATR box: an engine
      that picks its levels well should be rewarded for it
    - entry at the NEXT bar's open, never the signal bar's close
    - resolved within `--hold` bars or closed at market and marked expired
    - a bar touching both stop and target counts as the LOSS
    - 0.10% round-trip fee, converted to R as fee% ÷ (risk ÷ entry)

WHY THE FEE DOMINATES
    Cost in R = fee% ÷ ATR%. On 15m crypto the stop is often 0.2-0.5% wide, so
    a 0.10% round trip is 0.2-0.5R before the trade does anything. That single
    line, not the direction calls, is what made every rules-engine cell in the
    checklist negative. Any engine that trades small ranges pays it too.

    Gross is reported alongside net. Gross is not tradeable; it is there to
    show how much of the result the fee ate.

EVERY ENGINE SEES THE SAME BARS. Data is fetched once per pair and handed to
each engine, so a difference in the table is a difference in the engine.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))

ALGOTRADER = Path(os.environ.get(
    "CONFLUENCE_ENGINE_HOME", Path.home() / "algotrader")).expanduser()
if str(ALGOTRADER) not in sys.path:
    sys.path.insert(0, str(ALGOTRADER))

FEE_ROUND_TRIP = 0.0010          # 0.10%, same as the existing table
HOLD_USED = [8]                  # set from --hold, for the summary footnotes


# ---------------------------------------------------------------------------
# Data — one fetch per pair, shared by every engine

def _http_json(url: str):
    import json
    import urllib.request
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2 * (attempt + 1))


def _load_direct(symbol: str, timeframe: str, bars: int) -> pd.DataFrame:
    """Fallback when the algotrader package is not installed: the same keyless
    sources the backend uses. Binance for "BASE/QUOTE" pairs, Yahoo otherwise.
    Yahoo has no 4h bar, so 4h is resampled from 60m (UTC buckets)."""
    if "/" in symbol:
        pair = symbol.replace("/", "")
        rows = _http_json("https://api.binance.com/api/v3/klines"
                          f"?symbol={pair}&interval={timeframe}&limit={min(bars, 1000)}")
        df = pd.DataFrame(rows, columns=["t", "open", "high", "low", "close", "volume",
                                         "ct", "q", "n", "tb", "tq", "x"])
        df.index = pd.to_datetime(df["t"], unit="ms", utc=True)
        df = df[["open", "high", "low", "close", "volume"]].astype(float)
        # drop the in-progress bar
        if len(rows) and rows[-1][6] > time.time() * 1000:
            df = df.iloc[:-1]
        return df.tail(bars)

    from urllib.parse import quote
    interval, rng = {"1h": ("60m", "2y"), "4h": ("60m", "2y"),
                     "1d": ("1d", "10y"), "15m": ("15m", "60d")}[timeframe]
    j = _http_json(f"https://query1.finance.yahoo.com/v8/finance/chart/{quote(symbol)}"
                   f"?interval={interval}&range={rng}&includePrePost=false")
    res = j["chart"]["result"][0]
    q = res["indicators"]["quote"][0]
    df = pd.DataFrame({k: q[k] for k in ("open", "high", "low", "close", "volume")},
                      index=pd.to_datetime(res["timestamp"], unit="s", utc=True))
    df = df.dropna(subset=["close"]).astype(float)
    if timeframe == "4h":
        df = df.resample("4h").agg({"open": "first", "high": "max", "low": "min",
                                    "close": "last", "volume": "sum"}).dropna(subset=["close"])
    # Yahoo's last row is the live, unfinished bar whenever the market is open.
    bar = pd.Timedelta({"15m": "15min", "1h": "1h", "4h": "4h", "1d": "1D"}[timeframe])
    df = df[df.index + bar <= pd.Timestamp.now(tz="UTC")]
    return df.tail(bars)


def load_bars(symbol: str, timeframe: str, bars: int) -> pd.DataFrame:
    try:
        from algotrader.data.sources import get_source
    except ImportError:
        return _load_direct(symbol, timeframe, bars)

    source = "crypto" if "/" in symbol else "yahoo"
    days = {"5m": 55, "15m": 55, "30m": 55, "1h": 400, "4h": 700, "1d": 1800}
    # naive datetime: the source localises it itself and rejects a tz-aware one
    start = datetime.now() - timedelta(days=days.get(timeframe, 60))
    src = get_source(source, cache=True)
    df = src.fetch(symbol, start=start, end=None, timeframe=timeframe)
    return df.tail(bars)


# ---------------------------------------------------------------------------
# Trade accounting

@dataclass
class Trade:
    side: str
    entry: float
    stop: float
    target: float
    entry_i: int
    exit_i: int = -1
    outcome: str = "open"
    r_gross: float = float("nan")
    r_net: float = float("nan")
    entry_time: object = None


def resolve(bars: pd.DataFrame, t: Trade, hold: int) -> Trade:
    """Walk forward from the entry bar until stop, target or timeout."""
    risk = abs(t.entry - t.stop)
    if risk <= 0:
        t.outcome = "invalid"
        return t

    hi = bars["high"].to_numpy()
    lo = bars["low"].to_numpy()
    cl = bars["close"].to_numpy()
    long_side = t.side == "BUY"

    for j in range(t.entry_i, min(t.entry_i + hold, len(bars))):
        hit_sl = lo[j] <= t.stop if long_side else hi[j] >= t.stop
        hit_tp = hi[j] >= t.target if long_side else lo[j] <= t.target
        if hit_sl:                       # both on one bar -> the loss
            t.outcome, t.r_gross, t.exit_i = "SL", -1.0, j
            break
        if hit_tp:
            t.outcome = "TP"
            t.r_gross = abs(t.target - t.entry) / risk
            t.exit_i = j
            break
    else:
        j = min(t.entry_i + hold, len(bars)) - 1
        t.outcome, t.exit_i = "expired", j
        move = cl[j] - t.entry if long_side else t.entry - cl[j]
        t.r_gross = move / risk

    # Fee is a percentage of notional; in R it scales with how tight the stop is
    t.r_net = t.r_gross - (FEE_ROUND_TRIP * t.entry) / risk
    return t


# ---------------------------------------------------------------------------
# Engines

def signals_walkforward(bars: pd.DataFrame, timeframe: str, engine: str,
                        warmup: int, step: int = 1) -> list:
    """Feed the engine a growing window, exactly as production would."""
    mod = {"crt": "crt_signal", "rules": "rules_signal"}[engine.split("-")[0]]
    m = __import__(mod)

    out, last_i = [], -10 ** 9
    for i in range(warmup, len(bars), step):
        window = bars.iloc[: i + 1]
        try:
            r = m.analyse(window, "MEASURE", timeframe)
        except Exception:
            continue
        side = r.get("signal")
        if side not in ("BUY", "SELL"):
            continue
        entry, stop, target = (r.get("entry_price"), r.get("stop_loss"),
                               r.get("target_price"))
        if None in (entry, stop, target):
            continue
        if i - last_i < 1:
            continue
        last_i = i
        out.append((i, side, float(entry), float(stop), float(target)))
    return out


# ---------------------------------------------------------------------------
# Measurement

@dataclass
class Result:
    engine: str
    symbol: str
    timeframe: str
    trades: list = field(default_factory=list)
    note: str = ""
    offered: int = 0      # setups ICT produced before filtering
    vetoed: int = 0       # how many Confluence threw away

    def summary(self) -> dict:
        done = [t for t in self.trades if t.outcome in ("TP", "SL", "expired")]
        if not done:
            return {"n": 0, "win": 0.0, "gross": 0.0, "net": 0.0,
                    "avg_net": 0.0, "cost": 0.0, "expired": 0}
        wins = sum(1 for t in done if t.r_net > 0)
        gross = sum(t.r_gross for t in done)
        net = sum(t.r_net for t in done)
        return {
            "n": len(done),
            "win": 100.0 * wins / len(done),
            "gross": gross / len(done),
            "net": net / len(done),
            "avg_net": net / len(done),
            "cost": (gross - net) / len(done),
            "expired": sum(1 for t in done if t.outcome == "expired"),
        }


def measure(engine: str, symbol: str, timeframe: str, bars_df: pd.DataFrame,
            hold: int, walkforward: bool) -> Result:
    res = Result(engine, symbol, timeframe)
    base = engine.split("-")[0]
    try:
        if True:
            warmup = 120
            if len(bars_df) <= warmup + hold:
                res.note = "not enough bars"
                return res
            sigs = signals_walkforward(bars_df, timeframe, base, warmup)
    except Exception as exc:
        res.note = f"engine error: {type(exc).__name__}: {exc}"
        return res

    for i, side, entry, stop, target in sigs:
        if i + 1 >= len(bars_df):
            continue
        fill = float(bars_df["open"].iloc[i + 1])       # next-bar open, never the close
        risk = abs(entry - stop)
        if risk <= 0:
            continue
        # Re-anchor the engine's levels onto the actual fill so the R it is
        # scored against is the R it would really have taken.
        if side == "BUY":
            s, tg = fill - risk, fill + abs(target - entry)
        else:
            s, tg = fill + risk, fill - abs(target - entry)
        t = resolve(bars_df, Trade(side, fill, s, tg, i + 1), hold)
        t.entry_time = bars_df.index[i + 1]
        res.trades.append(t)
    return res


# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--engines", default="crt,rules")
    ap.add_argument("--symbols", default="BTC/USDT,ETH/USDT,SOL/USDT,GC=F,^NSEI")
    ap.add_argument("--timeframes", default="15m,1h")
    ap.add_argument("--bars", type=int, default=1000)
    ap.add_argument("--hold", type=int, default=8, help="bars to resolve")
    ap.add_argument("--walkforward", action="store_true",
                    help="kept for compatibility; every remaining engine is "
                         "already measured bar-by-bar")
    ap.add_argument("--oos-after", default=None,
                    help="YYYY-MM-DD: also report trades entered on/after this date "
                         "separately (data a previous run never saw)")
    a = ap.parse_args()
    HOLD_USED[0] = a.hold

    engines = [e.strip() for e in a.engines.split(",") if e.strip()]
    symbols = [s.strip() for s in a.symbols.split(",") if s.strip()]
    tfs = [t.strip() for t in a.timeframes.split(",") if t.strip()]

    print(f"\n{a.bars} bars/pair · entry next-bar open · {a.hold} bars to resolve "
          f"· {FEE_ROUND_TRIP * 100:.2f}% round trip")
    print("NET is after fees. Gross is not tradeable.\n")

    results: list[Result] = []
    for sym in symbols:
        for tf in tfs:
            try:
                bars = load_bars(sym, tf, a.bars)
            except Exception as exc:
                print(f"  ! {sym} {tf}: {exc}")
                continue
            if len(bars) < 300:
                print(f"  ! {sym} {tf}: only {len(bars)} bars")
                continue
            for eng in engines:
                t0 = time.time()
                r = measure(eng, sym, tf, bars, a.hold, a.walkforward)
                results.append(r)
                s = r.summary()
                flag = f"  [{r.note}]" if r.note else ""
                print(f"  {sym:<10} {tf:<4} {eng:<11} n={s['n']:<4} "
                      f"win={s['win']:5.1f}%  net={s['net']:+.3f}R  "
                      f"({time.time() - t0:.0f}s){flag}")

    print("\n" + "=" * 82)
    print(f"{'engine':<12} {'signals':>8} {'win%':>7} {'gross R':>9} "
          f"{'fee R':>8} {'NET R':>9} {'expired':>8}")
    print("-" * 82)
    for eng in engines:
        rs = [r for r in results if r.engine == eng]
        done = [t for r in rs for t in r.trades if t.outcome in ("TP", "SL", "expired")]
        if not done:
            print(f"{eng:<12} {'0':>8}   no resolved signals")
            continue
        wins = sum(1 for t in done if t.r_net > 0)
        g = np.mean([t.r_gross for t in done])
        n_ = np.mean([t.r_net for t in done])
        sd = np.std([t.r_net for t in done], ddof=1) if len(done) > 1 else float("nan")
        ci = 1.96 * sd / np.sqrt(len(done)) if len(done) > 1 else float("nan")
        print(f"{eng:<12} {len(done):>8} {100 * wins / len(done):>6.1f}% "
              f"{g:>+9.3f} {g - n_:>8.3f} {n_:>+9.3f} "
              f"{sum(1 for t in done if t.outcome == 'expired'):>8}")
        lo_ci, hi_ci = n_ - ci, n_ + ci
        # Three outcomes, not two. A CI entirely BELOW zero is not "noise" —
        # it is a reliable loss, which is a stronger statement than uncertainty
        # and must not be reported as the same thing.
        if lo_ci > 0:
            verdict = "<- clears zero: reliably positive"
        elif hi_ci < 0:
            verdict = "<- entirely below zero: reliably NEGATIVE"
        else:
            verdict = "<- crosses zero: indistinguishable from noise"
        print(f"{'':<12} {'':>8} 95% CI on net: {lo_ci:+.3f} .. {hi_ci:+.3f}   {verdict}")
        offered = sum(r.offered for r in rs)
        if offered:
            vetoed = sum(r.vetoed for r in rs)
            print(f"{'':<12} {'':>8} filter kept {offered - vetoed}/{offered} "
                  f"ICT setups ({100 * vetoed / offered:.0f}% vetoed)")
        exp = sum(1 for t in done if t.outcome == "expired")
        if exp / len(done) > 0.5:
            print(f"{'':<12} {'':>8} {100 * exp / len(done):.0f}% expired unresolved — "
                  f"--hold {HOLD_USED[0]} is too short for this engine's targets")
    print("=" * 82)

    if a.oos_after:
        cut = pd.Timestamp(a.oos_after, tz="UTC")
        print(f"\nSplit at {a.oos_after} — per engine x timeframe")
        print(f"{'engine':<8} {'tf':<4} {'period':<8} {'n':>5} {'win%':>6} {'fee R':>7} "
              f"{'NET R':>8}  95% CI")
        for eng in engines:
            for tf in tfs:
                done = [t for r in results if r.engine == eng and r.timeframe == tf
                        for t in r.trades if t.outcome in ("TP", "SL", "expired")]
                for label, part in (("before", [t for t in done if t.entry_time < cut]),
                                    ("after", [t for t in done if t.entry_time >= cut])):
                    if len(part) < 2:
                        print(f"{eng:<8} {tf:<4} {label:<8} {len(part):>5}   too few")
                        continue
                    nets = np.array([t.r_net for t in part])
                    g = np.mean([t.r_gross for t in part])
                    ci = 1.96 * nets.std(ddof=1) / np.sqrt(len(nets))
                    print(f"{eng:<8} {tf:<4} {label:<8} {len(part):>5} "
                          f"{100 * (nets > 0).mean():>5.1f}% {g - nets.mean():>7.3f} "
                          f"{nets.mean():>+8.3f}  {nets.mean() - ci:+.3f} .. {nets.mean() + ci:+.3f}")
    print("\nA net CI that crosses zero means the result is indistinguishable")
    print("from noise. TRADING-CHECKLIST.md asks for 200+ resolved signals with")
    print("a CI clearing zero before risking money. That bar is the point.\n")


if __name__ == "__main__":
    main()
