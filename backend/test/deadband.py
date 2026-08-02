"""Does a deadband on the trend check help?

The trend check is a hard SMA20 vs SMA50 compare with no minimum separation.
When the two are nearly equal the answer is noise — seen live on ETH 1h with
the averages 0.01 apart deciding the verdict.

Variants tested (all on top of the LIVE gate: 6 of 7 checks + trend mandatory):
  current  — hard compare, no deadband
  fail_k   — if |sma20-sma50| < k*ATR, the trend check FAILS (no clear trend)
  slope_k  — inside the deadband, fall back to price vs SMA50

Walk-forward: 60% in-sample / 40% out-of-sample, split per symbol on time.
A variant only ships if it holds OUT-of-sample. Three previous candidates
looked good in-sample and died on this split.
"""
import sys; sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, urllib.request, math
import indicators, patterns as pat, market_state
from analyze_chart import build_dataframe, generate_signal, _higher_tf_bias

BARS = 8
STOP_M, TGT_M = 1.0, 2.0          # legacy exits — what is live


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
    """The 6 non-trend checks of the live 7-item gate."""
    i = s.get("indicators") or {}
    side = s["signal"]
    c = {}
    c["dir"] = True                                    # directional by construction
    c["conf"] = (s.get("confidence") or 0) >= 60
    r = i.get("rsi")
    c["rsi"] = False if r is None else (r < 60 if side == "BUY" else r > 40)
    m, ms = i.get("macd"), i.get("macd_signal")
    c["macd"] = False if (m is None or ms is None) else ((side == "BUY" and m > ms) or (side == "SELL" and m <= ms))
    c["pat"] = len(s.get("patterns_detected", [])) > 0
    c["fresh"] = True                                  # fresh by construction in replay
    return c


def trend_variant(s, mode, k):
    """Returns (passes, was_in_deadband)."""
    i = s.get("indicators") or {}
    side = s["signal"]
    a, b, atr = i.get("sma_20"), i.get("sma_50"), i.get("atr")
    if a is None or b is None:
        return False, False
    hard = (side == "BUY" and a > b) or (side == "SELL" and a <= b)
    if mode == "current" or not atr or atr <= 0:
        return hard, False
    inside = abs(a - b) < k * atr
    if not inside:
        return hard, False
    if mode == "fail":
        return False, True
    if mode == "slope":
        px = i.get("_close")
        if px is None or b is None:
            return False, True
        return ((side == "BUY" and px > b) or (side == "SELL" and px <= b)), True
    return hard, True


rows = []
for sym in ["BTC-USD", "ETH-USD", "XAUUSD", "SOL-USD"]:
    cd = json.loads(urllib.request.urlopen(
        f"http://localhost:3000/api/v1/market-data/{sym}?timeframe=1h&limit=1000",
        timeout=60).read())["data"]
    df = indicators.add_all(build_dataframe(cd))
    n = len(df)
    for i in range(60, n - 1):
        sub = df.iloc[:i + 1]
        p = pat.detect_candlestick_patterns(sub)
        l = pat.find_support_resistance(sub)
        s = generate_signal(sub, p, l, market_state.detect_state(sub), _higher_tf_bias(sub))
        if s["signal"] not in ("BUY", "SELL"):
            continue
        atr = (s.get("indicators") or {}).get("atr")
        if not atr or atr <= 0:
            continue
        s.setdefault("indicators", {})["_close"] = float(sub["close"].iloc[-1])
        rows.append({
            "sym": sym,
            "pos": i / n,                       # 0..1 position in this symbol's history
            "s": s,
            "base": base_checks(s),
            "R": sim(cd[i + 1:], s["signal"], float(sub["close"].iloc[-1]), float(atr)),
        })

print(f"  replayed {len(rows)} directional signals across 4 instruments, 1h\n")


def take(r, mode, k):
    """Live gate: 6 of 7 checks AND trend mandatory."""
    tr, inside = trend_variant(r["s"], mode, k)
    score = sum(r["base"].values()) + (1 if tr else 0)
    return (score >= 6 and tr), inside


def stat(R):
    n = len(R)
    if n < 25:
        return None
    mu = sum(R) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in R) / (n - 1))
    se = sd / math.sqrt(n)
    wins = sum(1 for x in R if x > 0)
    return dict(n=n, mu=mu, lo=mu - 1.96 * se, hi=mu + 1.96 * se, win=100 * wins / n)


def report(label, mode, k):
    IS = [r for r in rows if r["pos"] < 0.60]
    OS = [r for r in rows if r["pos"] >= 0.60]
    out = []
    for name, pop in (("ALL", rows), ("IS", IS), ("OS", OS)):
        R = [r["R"] for r in pop if take(r, mode, k)[0]]
        out.append((name, stat(R)))
    a = dict(out)
    def f(x):
        return "  n=%4d %4.0f%% %+.3fR [%+.3f,%+.3f]" % (x["n"], x["win"], x["mu"], x["lo"], x["hi"]) if x else "  (too few)      "
    holds = a["OS"] and a["ALL"] and a["OS"]["mu"] > 0
    print(f"  {label:<22}{f(a['ALL'])}")
    print(f"  {'':<22}   IS:{f(a['IS'])}")
    print(f"  {'':<22}   OS:{f(a['OS'])}{'  <-- holds' if holds else '  <-- FAILS out-of-sample' if a['OS'] else ''}")
    print()
    return a


print("═══ LIVE GATE vs DEADBAND VARIANTS (walk-forward 60/40) ═══\n")
base = report("current (live)", "current", 0)
for k in (0.05, 0.10, 0.25, 0.50):
    report(f"fail inside {k:.2f}xATR", "fail", k)
for k in (0.10, 0.25):
    report(f"slope inside {k:.2f}xATR", "slope", k)

# How often is the deadband even hit?
for k in (0.05, 0.10, 0.25, 0.50):
    hit = sum(1 for r in rows if trend_variant(r["s"], "fail", k)[1])
    takes = sum(1 for r in rows if take(r, "current", 0)[0])
    hit_in_take = sum(1 for r in rows
                      if take(r, "current", 0)[0] and trend_variant(r["s"], "fail", k)[1])
    print(f"  k={k:.2f}: deadband hit on {hit:4d}/{len(rows)} signals "
          f"({100*hit/len(rows):.0f}%), and on {hit_in_take}/{takes} current TAKEs "
          f"({100*hit_in_take/max(1,takes):.0f}%)")
