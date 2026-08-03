"""The SMA cross says UP while price has fallen all week. Does that cost money?

Observed 3 Aug 2026: BTC -4.27% over a week, ETH -6.05%, and the SMA20/SMA50
cross read UPTREND on both — by 0.107% and 0.09% respectively. Trend alignment
is MANDATORY for TAKE, so a lagging trend read is what lets a BUY through a
falling market.

Question: when the cross disagrees with actual price direction, are those
signals worse? And does adding a plain price-direction requirement help?

Variants (all on the LIVE gate: 6 of 7 + trend mandatory):
  current   — trend = SMA20 vs SMA50
  slope_N   — trend ALSO requires price change over the last N bars to agree
  roc_only  — trend = price change over N bars, replacing the cross entirely

Walk-forward 60/40 plus a paired test on the disagreements.

  ml/venv/bin/python backend/test/trendDisagreement.py
"""
import sys; sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, urllib.request, math
import indicators, patterns as pat, market_state
from analyze_chart import build_dataframe, generate_signal, _higher_tf_bias

BARS, STOP_M, TGT_M = 8, 1.0, 2.0


def sim(after, side, e, atr):
    tgt = e + TGT_M * atr if side == "BUY" else e - TGT_M * atr
    stop = e - STOP_M * atr if side == "BUY" else e + STOP_M * atr
    for c in after[:BARS]:
        if side == "BUY":
            if c["low"] <= stop: return -1.0
            if c["high"] >= tgt: return TGT_M / STOP_M
        else:
            if c["high"] >= stop: return -1.0
            if c["low"] <= tgt: return TGT_M / STOP_M
    return 0.0


def other_checks(s):
    i = s.get("indicators") or {}
    side = s["signal"]
    return {
        "dir": True,
        "conf": (s.get("confidence") or 0) >= 60,
        "rsi": False if i.get("rsi") is None else (i["rsi"] < 60 if side == "BUY" else i["rsi"] > 40),
        "macd": False if (i.get("macd") is None or i.get("macd_signal") is None)
                else ((side == "BUY" and i["macd"] > i["macd_signal"]) or (side == "SELL" and i["macd"] <= i["macd_signal"])),
        "pat": len(s.get("patterns_detected", [])) > 0,
        "fresh": True,
    }


def cross_up(s):
    i = s.get("indicators") or {}
    a, b = i.get("sma_20"), i.get("sma_50")
    return None if (a is None or b is None) else a > b


def trend_ok(r, mode, n=24):
    side = r["s"]["signal"]
    up = r["cross_up"]
    if up is None: return False
    cross = (side == "BUY" and up) or (side == "SELL" and not up)
    roc = r["roc"].get(n)
    if roc is None: return cross if mode != "roc_only" else False
    price_up = roc > 0
    price = (side == "BUY" and price_up) or (side == "SELL" and not price_up)
    if mode == "current": return cross
    if mode == "roc_only": return price
    return cross and price          # slope_N


def is_take(r, mode, n=24):
    t = trend_ok(r, mode, n)
    return (sum(r["checks"].values()) + (1 if t else 0)) >= 6 and t


rows = []
for sym in ["BTC-USD", "ETH-USD", "XAUUSD", "SOL-USD"]:
    cd = json.loads(urllib.request.urlopen(
        f"http://localhost:3000/api/v1/market-data/{sym}?timeframe=1h&limit=1000", timeout=60).read())["data"]
    df = indicators.add_all(build_dataframe(cd))
    closes = [c["close"] for c in cd]
    for i in range(60, len(df) - 1):
        sub = df.iloc[:i + 1]
        s = generate_signal(sub, pat.detect_candlestick_patterns(sub),
                            pat.find_support_resistance(sub),
                            market_state.detect_state(sub), _higher_tf_bias(sub))
        if s["signal"] not in ("BUY", "SELL"): continue
        atr = (s.get("indicators") or {}).get("atr")
        if not atr or atr <= 0: continue
        px = closes[i]
        roc = {}
        for n in (6, 24, 72):
            roc[n] = (100 * (px - closes[i - n]) / closes[i - n]) if i - n >= 0 else None
        rows.append({"sym": sym, "pos": i / len(df), "s": s, "checks": other_checks(s),
                     "cross_up": cross_up(s), "roc": roc,
                     "R": sim(cd[i + 1:], s["signal"], px, float(atr))})


def stat(R):
    n = len(R)
    if n < 20: return None
    mu = sum(R) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in R) / (n - 1)) if n > 1 else 0
    se = sd / math.sqrt(n)
    return dict(n=n, mu=mu, lo=mu - 1.96 * se, hi=mu + 1.96 * se,
                win=100 * sum(1 for x in R if x > 0) / n)


def f(x):
    return "n=%4d %3.0f%% %+.3fR [%+.3f,%+.3f]" % (x["n"], x["win"], x["mu"], x["lo"], x["hi"]) if x else "(too few)"


print(f"\n  {len(rows)} directional signals, 1h, 4 instruments")

# How often does the cross contradict actual price direction?
for n in (6, 24, 72):
    dis = [r for r in rows if r["cross_up"] is not None and r["roc"].get(n) is not None
           and (r["cross_up"] != (r["roc"][n] > 0))]
    print(f"  SMA cross disagrees with {n}h price direction: {len(dis):4d} "
          f"({100*len(dis)/len(rows):.0f}% of signals)")

print("\n═══ CURRENT TAKEs split by whether price AGREES with the cross ═══")
for n in (6, 24, 72):
    agree = stat([r["R"] for r in rows if is_take(r, "current")
                  and r["roc"].get(n) is not None and trend_ok(r, "slope", n)])
    dis = stat([r["R"] for r in rows if is_take(r, "current")
                and r["roc"].get(n) is not None and not trend_ok(r, "slope", n)])
    print(f"  {n:>3}h  price AGREES    {f(agree)}")
    print(f"       price DISAGREES {f(dis)}")
    print()

print("═══ VARIANTS (walk-forward 60/40) ═══")
combos = [("current", 24), ("slope", 6), ("slope", 24), ("slope", 72), ("roc_only", 24)]
for mode, n in combos:
    lbl = mode if mode == "current" else f"{mode}_{n}h"
    ALL = stat([r["R"] for r in rows if is_take(r, mode, n)])
    IS = stat([r["R"] for r in rows if r["pos"] < 0.60 and is_take(r, mode, n)])
    OS = stat([r["R"] for r in rows if r["pos"] >= 0.60 and is_take(r, mode, n)])
    print(f"  {lbl:<12} ALL {f(ALL)}")
    print(f"  {'':<12} IS  {f(IS)}")
    print(f"  {'':<12} OS  {f(OS)}{'  <- holds' if OS and OS['mu'] > 0 else '  <- FAILS OOS' if OS else ''}")
    print()

print("═══ PAIRED — dropped signals should be NEGATIVE ═══")
for mode, n in [("slope", 6), ("slope", 24), ("slope", 72)]:
    for lbl, lo, hi in (("ALL", 0.0, 1.01), ("IS", 0.0, 0.60), ("OS", 0.60, 1.01)):
        d = stat([r["R"] for r in rows if lo <= r["pos"] < hi
                  and is_take(r, "current") and not is_take(r, mode, n)])
        tag = ""
        if lbl == "ALL" and d:
            tag = "  <- removes losers" if d["mu"] < 0 else "  <- removes WINNERS"
        print(f"  slope_{n}h {lbl:<4} dropped {f(d)}{tag}")
    print()
