"""Backtest CRT + TBS, net of cost, walk-forward.

CRT uses STRUCTURAL levels (sweep wick, far side of range), so unlike the rules
engine its R:R varies per setup. Cost in R therefore varies too — a setup with a
tight stop pays a much larger fraction of its risk in fees. Each trade is netted
against its own cost.

  ml/venv/bin/python backend/test/crt_backtest.py
"""
import sys
sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, math, urllib.request
import pandas as pd
import crt_signal
from analyze_chart import build_dataframe

FEE_PCT = 0.10
MAX_BARS = 32          # LTF bars a setup is given to resolve
SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD", "XAUUSD"]
PAIRS = [("15m", "1h"), ("1h", "4h"), ("4h", "1D")]


def med(xs):
    s = sorted(xs); n = len(s)
    return None if not n else (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2)


def stat(pairs):
    n = len(pairs)
    if n < 20:
        return None
    nets = [g - c for g, c in pairs]
    mu = sum(nets) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in nets) / (n - 1)) if n > 1 else 0
    se = sd / math.sqrt(n)
    return dict(n=n, win=100 * sum(1 for g, _ in pairs if g > 0) / n,
                gross=sum(g for g, _ in pairs) / n, net=mu,
                lo=mu - 1.96 * se, hi=mu + 1.96 * se, cost=med([c for _, c in pairs]))


def f(s):
    if not s:
        return "(too few trades)"
    return (f"n={s['n']:<4} win {s['win']:5.1f}%  gross {s['gross']:+.3f}R  "
            f"NET {s['net']:+.3f}R [{s['lo']:+.3f},{s['hi']:+.3f}]  cost {s['cost']:.3f}R")


def run(sym, ltf, htf_rule, min_rr=0.0):
    cd = json.loads(urllib.request.urlopen(
        f"http://localhost:3000/api/v1/market-data/{sym}?timeframe={ltf}&limit=1000",
        timeout=60).read())["data"]
    if len(cd) < 200:
        return [], []
    df = build_dataframe(cd)
    htf = crt_signal.resample_htf(df, htf_rule)
    if len(htf) < 5:
        return [], []

    out, oos = [], []
    # Walk the HTF candles; each closed one may produce a setup, resolved on the
    # LTF bars that follow it.
    for k in range(2, len(htf)):
        window = htf.iloc[:k]
        setup = crt_signal.find_setup(window)
        if not setup or "side" not in setup:
            continue
        if setup["rr"] < min_rr:
            continue

        # LTF bars strictly AFTER the HTF candle that produced the setup.
        htf_close_time = htf.index[k - 1]
        fut = df[df.index > htf_close_time]
        if len(fut) < 2:
            continue
        fut = fut.iloc[:MAX_BARS]

        side, entry, stop, target = setup["side"], setup["entry"], setup["stop"], setup["target"]
        risk = abs(entry - stop)
        if risk <= 0:
            continue
        rr = abs(target - entry) / risk
        cost = FEE_PCT / (100 * risk / entry)   # fees expressed in R for THIS setup

        R = 0.0
        for _, b in fut.iterrows():
            hi, lo = float(b["high"]), float(b["low"])
            if side == "BUY":
                if lo <= stop: R = -1.0; break
                if hi >= target: R = rr; break
            else:
                if hi >= stop: R = -1.0; break
                if lo <= target: R = rr; break
        out.append((R, cost))
        if k / len(htf) >= 0.60:
            oos.append((R, cost))
    return out, oos


print(f"\n  CRT + TBS · fee {FEE_PCT}% round trip · {MAX_BARS} LTF bars to resolve\n")
for ltf, htf_rule in PAIRS:
    print(f"  ══ {ltf} entries, {htf_rule} range ══")
    tot, tot_oos = [], []
    for sym in SYMBOLS:
        try:
            a, o = run(sym, ltf, htf_rule)
        except Exception as e:
            print(f"    {sym:<9} error: {str(e)[:60]}")
            continue
        tot += a; tot_oos += o
        print(f"    {sym:<9} {f(stat(a))}")
    print(f"    {'ALL':<9} {f(stat(tot))}")
    print(f"    {'  OOS':<9} {f(stat(tot_oos))}")
    print()

print("  ── does filtering to R:R >= 1.5 help? (15m/1h) ──")
for mr in (0.0, 1.0, 1.5, 2.0):
    tot = []
    for sym in SYMBOLS:
        try:
            a, _ = run(sym, "15m", "1h", min_rr=mr)
            tot += a
        except Exception:
            pass
    print(f"    min R:R {mr:<4} {f(stat(tot))}")
