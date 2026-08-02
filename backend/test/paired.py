"""Paired test: only the signals where current and candidate DISAGREE.

Comparing two gates over their full populations is misleading here — they share
~90% of their signals, so both numbers move together and the overlapping CIs say
nothing. The real question is narrower:

  when the deadband CHANGES a decision, is the change right?

Two disagreement sets:
  DROPPED — current says TAKE, candidate says no. Good if their R is NEGATIVE.
  ADDED   — candidate says TAKE, current says no. Good if their R is POSITIVE.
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


def base_checks(s):
    i = s.get("indicators") or {}; side = s["signal"]
    return {
        "dir": True,
        "conf": (s.get("confidence") or 0) >= 60,
        "rsi": False if i.get("rsi") is None else (i["rsi"] < 60 if side == "BUY" else i["rsi"] > 40),
        "macd": False if (i.get("macd") is None or i.get("macd_signal") is None)
                else ((side == "BUY" and i["macd"] > i["macd_signal"]) or (side == "SELL" and i["macd"] <= i["macd_signal"])),
        "pat": len(s.get("patterns_detected", [])) > 0,
        "fresh": True,
    }


def trend(s, mode, k):
    i = s.get("indicators") or {}; side = s["signal"]
    a, b, atr = i.get("sma_20"), i.get("sma_50"), i.get("atr")
    if a is None or b is None: return False
    hard = (side == "BUY" and a > b) or (side == "SELL" and a <= b)
    if mode == "current" or not atr or atr <= 0: return hard
    if abs(a - b) >= k * atr: return hard
    if mode == "fail": return False
    px = i.get("_close")
    if px is None: return False
    return (side == "BUY" and px > b) or (side == "SELL" and px <= b)


def is_take(r, mode, k):
    t = trend(r["s"], mode, k)
    return (sum(r["base"].values()) + (1 if t else 0)) >= 6 and t


rows = []
for sym in ["BTC-USD", "ETH-USD", "XAUUSD", "SOL-USD"]:
    cd = json.loads(urllib.request.urlopen(
        f"http://localhost:3000/api/v1/market-data/{sym}?timeframe=1h&limit=1000", timeout=60).read())["data"]
    df = indicators.add_all(build_dataframe(cd))
    for i in range(60, len(df) - 1):
        sub = df.iloc[:i + 1]
        s = generate_signal(sub, pat.detect_candlestick_patterns(sub),
                            pat.find_support_resistance(sub),
                            market_state.detect_state(sub), _higher_tf_bias(sub))
        if s["signal"] not in ("BUY", "SELL"): continue
        atr = (s.get("indicators") or {}).get("atr")
        if not atr or atr <= 0: continue
        s.setdefault("indicators", {})["_close"] = float(sub["close"].iloc[-1])
        rows.append({"pos": i / len(df), "s": s, "base": base_checks(s),
                     "R": sim(cd[i + 1:], s["signal"], float(sub["close"].iloc[-1]), float(atr))})


def stat(R):
    n = len(R)
    if n < 20: return None
    mu = sum(R) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in R) / (n - 1)) if n > 1 else 0
    se = sd / math.sqrt(n)
    return dict(n=n, mu=mu, lo=mu - 1.96 * se, hi=mu + 1.96 * se,
                win=100 * sum(1 for x in R if x > 0) / n)


def f(x):
    return "n=%3d %3.0f%% %+.3fR [%+.3f,%+.3f]" % (x["n"], x["win"], x["mu"], x["lo"], x["hi"]) if x else "(too few to read)"


print(f"\n  {len(rows)} directional signals\n")
print("═══ PAIRED DISAGREEMENT TEST ═══")
print("  DROPPED should be NEGATIVE (we removed losers)")
print("  ADDED   should be POSITIVE (we let in winners)\n")

for mode, k in [("fail", 0.10), ("fail", 0.25), ("slope", 0.10), ("slope", 0.25), ("slope", 0.50)]:
    dropped = [r["R"] for r in rows if is_take(r, "current", 0) and not is_take(r, mode, k)]
    added = [r["R"] for r in rows if not is_take(r, "current", 0) and is_take(r, mode, k)]
    d, a = stat(dropped), stat(added)
    print(f"  {mode} {k:.2f}xATR")
    print(f"      DROPPED  {f(d)}  {'✅ removed losers' if d and d['mu'] < 0 else '❌ removed WINNERS' if d else ''}")
    print(f"      ADDED    {f(a)}  {'✅ added winners' if a and a['mu'] > 0 else '❌ added losers' if a else ''}")
    # split-half stability of the disagreement effect
    for half, lo, hi in (("IS", 0.0, 0.60), ("OS", 0.60, 1.01)):
        dd = stat([r["R"] for r in rows if lo <= r["pos"] < hi and is_take(r, "current", 0) and not is_take(r, mode, k)])
        aa = stat([r["R"] for r in rows if lo <= r["pos"] < hi and not is_take(r, "current", 0) and is_take(r, mode, k)])
        print(f"        {half}: dropped {f(dd)} | added {f(aa)}")
    print()
