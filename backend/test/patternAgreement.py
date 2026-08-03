"""Should the 'Confirming pattern' check require the pattern to AGREE?

Today it is `patterns_detected.length > 0` — any pattern passes, including one
that points the other way. A BUY passes on a Shooting Star; a SELL passes on a
Hammer. Seen live on XAUUSD, which produced
['Doji','Doji','Shooting Star','Hammer','Bullish Engulfing'] — mutually
contradictory — and scored the check as passing on a BUY.

Variants (all on the LIVE gate: 6 of 7 checks + trend mandatory):
  current  — any pattern at all
  agree    — at least one pattern agreeing with the side (Doji is neutral)
  net      — agreeing patterns strictly outnumber opposing ones

Walk-forward 60/40 plus a PAIRED test on the signals where the gates disagree,
because the variants share most of their population and side-by-side CIs would
overlap into meaninglessness.

  ml/venv/bin/python backend/test/patternAgreement.py
"""
import sys; sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, urllib.request, math
import indicators, patterns as pat, market_state
from analyze_chart import build_dataframe, generate_signal, _higher_tf_bias

BARS, STOP_M, TGT_M = 8, 1.0, 2.0
BULL = {"Bullish Engulfing", "Hammer", "Morning Star"}
BEAR = {"Bearish Engulfing", "Shooting Star", "Evening Star"}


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


def pattern_check(s, mode):
    pats = s.get("patterns_detected", []) or []
    side = s["signal"]
    if mode == "current":
        return len(pats) > 0
    agree = sum(1 for p in pats if p in (BULL if side == "BUY" else BEAR))
    against = sum(1 for p in pats if p in (BEAR if side == "BUY" else BULL))
    if mode == "agree":
        return agree > 0
    return agree > against


def other_checks(s):
    i = s.get("indicators") or {}
    side = s["signal"]
    a, b = i.get("sma_20"), i.get("sma_50")
    trend = False if (a is None or b is None) else ((side == "BUY" and a > b) or (side == "SELL" and a <= b))
    return {
        "dir": True,
        "conf": (s.get("confidence") or 0) >= 60,
        "trend": trend,
        "rsi": False if i.get("rsi") is None else (i["rsi"] < 60 if side == "BUY" else i["rsi"] > 40),
        "macd": False if (i.get("macd") is None or i.get("macd_signal") is None)
                else ((side == "BUY" and i["macd"] > i["macd_signal"]) or (side == "SELL" and i["macd"] <= i["macd_signal"])),
        "fresh": True,
    }, trend


def is_take(r, mode):
    c, trend = r["checks"], r["trend"]
    score = sum(c.values()) + (1 if pattern_check(r["s"], mode) else 0)
    return score >= 6 and trend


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
        ch, tr = other_checks(s)
        rows.append({"sym": sym, "pos": i / len(df), "s": s, "checks": ch, "trend": tr,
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
    return "n=%4d %3.0f%% %+.3fR [%+.3f,%+.3f]" % (x["n"], x["win"], x["mu"], x["lo"], x["hi"]) if x else "(too few)"


print(f"\n  {len(rows)} directional signals, 1h, 4 instruments")
contradictory = sum(1 for r in rows
                    if any(p in BULL for p in r["s"].get("patterns_detected", []))
                    and any(p in BEAR for p in r["s"].get("patterns_detected", [])))
print(f"  signals carrying BOTH bullish and bearish patterns at once: {contradictory} "
      f"({100*contradictory/len(rows):.0f}%)\n")

print("═══ POPULATION (walk-forward 60/40) ═══")
for mode in ("current", "agree", "net"):
    ALL = stat([r["R"] for r in rows if is_take(r, mode)])
    IS = stat([r["R"] for r in rows if r["pos"] < 0.60 and is_take(r, mode)])
    OS = stat([r["R"] for r in rows if r["pos"] >= 0.60 and is_take(r, mode)])
    print(f"  {mode:<9} ALL {f(ALL)}")
    print(f"  {'':<9} IS  {f(IS)}")
    print(f"  {'':<9} OS  {f(OS)}{'  <- holds' if OS and OS['mu'] > 0 else '  <- FAILS OOS' if OS else ''}")
    print()

print("═══ PAIRED — only where the gates disagree ═══")
print("  DROPPED should be NEGATIVE (removed losers)\n")
for mode in ("agree", "net"):
    for lbl, lo, hi in (("ALL", 0.0, 1.01), ("IS", 0.0, 0.60), ("OS", 0.60, 1.01)):
        d = stat([r["R"] for r in rows if lo <= r["pos"] < hi and is_take(r, "current") and not is_take(r, mode)])
        a = stat([r["R"] for r in rows if lo <= r["pos"] < hi and not is_take(r, "current") and is_take(r, mode)])
        tag = "" if lbl != "ALL" else ("  <- removes losers" if d and d["mu"] < 0 else "  <- removes WINNERS" if d else "")
        print(f"  {mode:<6} {lbl:<4} dropped {f(d)}{tag}")
        if a: print(f"  {'':<6} {'':<4} added   {f(a)}")
    print()

# Per-instrument: is gold the one being carried by junk patterns?
print("═══ PER-INSTRUMENT: how often does the pattern check pass? ═══")
for sym in ["BTC-USD", "ETH-USD", "XAUUSD", "SOL-USD"]:
    sub = [r for r in rows if r["sym"] == sym]
    if not sub: continue
    cur = 100 * sum(1 for r in sub if pattern_check(r["s"], "current")) / len(sub)
    agr = 100 * sum(1 for r in sub if pattern_check(r["s"], "agree")) / len(sub)
    print(f"  {sym:<9} any pattern {cur:5.1f}%   agreeing pattern {agr:5.1f}%   (n={len(sub)})")
