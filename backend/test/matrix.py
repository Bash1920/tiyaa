"""Instrument x timeframe, rules engine, NET of cost, with a walk-forward split.

Answers "what should I actually trade" with numbers instead of preference.
Rules engine only: the AI agreed with it on 14 of 15 head-to-head bars, so the
instrument/timeframe question is separable from the engine question.
"""
import sys
sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, math, urllib.request
import indicators, patterns as pat, market_state
from analyze_chart import build_dataframe, generate_signal, _higher_tf_bias

BARS_TO_RESOLVE = 8
STOP_M, TGT_M = 1.0, 2.0
FEE_PCT = 0.10
SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD", "XAUUSD", "BNB-USD", "XRP-USD"]
TFS = ["15m", "1h", "4h"]


def sim(after, side, entry, atr):
    tgt = entry + TGT_M * atr if side == "BUY" else entry - TGT_M * atr
    stop = entry - STOP_M * atr if side == "BUY" else entry + STOP_M * atr
    for c in after[:BARS_TO_RESOLVE]:
        if side == "BUY":
            if c["low"] <= stop: return -1.0
            if c["high"] >= tgt: return TGT_M / STOP_M
        else:
            if c["high"] >= stop: return -1.0
            if c["low"] <= tgt: return TGT_M / STOP_M
    return 0.0


def med(xs):
    s = sorted(xs); n = len(s)
    return None if not n else (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2)


def stat(pairs):
    n = len(pairs)
    if n < 25:
        return None
    nets = [g - c for g, c in pairs]
    mu = sum(nets) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in nets) / (n - 1))
    se = sd / math.sqrt(n)
    return dict(n=n, win=100 * sum(1 for g, _ in pairs if g > 0) / n,
                gross=sum(g for g, _ in pairs) / n, net=mu,
                lo=mu - 1.96 * se, hi=mu + 1.96 * se,
                cost=med([c for _, c in pairs]))


rows = {}
for tf in TFS:
    for sym in SYMBOLS:
        try:
            cd = json.loads(urllib.request.urlopen(
                f"http://localhost:3000/api/v1/market-data/{sym}?timeframe={tf}&limit=1000",
                timeout=60).read())["data"]
        except Exception:
            continue
        if len(cd) < 200:
            continue
        df = indicators.add_all(build_dataframe(cd))
        allp, oosp = [], []
        n = len(df)
        for i in range(80, n - BARS_TO_RESOLVE - 1):
            sub = df.iloc[:i + 1]
            atr = sub["atr"].iloc[-1]
            if not atr or atr != atr or atr <= 0:
                continue
            s = generate_signal(sub, pat.detect_candlestick_patterns(sub),
                                pat.find_support_resistance(sub),
                                market_state.detect_state(sub), _higher_tf_bias(sub))
            if s["signal"] not in ("BUY", "SELL"):
                continue
            entry = float(sub["close"].iloc[-1])
            cost = FEE_PCT / (100 * float(atr) / entry)
            R = sim(cd[i + 1:], s["signal"], entry, float(atr))
            allp.append((R, cost))
            if i / n >= 0.60:
                oosp.append((R, cost))
        rows[(tf, sym)] = (stat(allp), stat(oosp))

print(f"\n  Rules engine · fee {FEE_PCT}% round trip · stop 1xATR / target 2xATR · 8 bars\n")
hdr = f"  {'timeframe':<6} {'instrument':<9} {'n':>5} {'win':>6} {'gross':>8} {'NET':>9} {'95% CI (net)':>20} {'cost':>7}  OOS net"
print(hdr); print("  " + "-" * (len(hdr) - 2))
for tf in TFS:
    for sym in SYMBOLS:
        v = rows.get((tf, sym))
        if not v or not v[0]:
            continue
        a, o = v
        oos = f"{o['net']:+.3f}R" if o else "  n/a"
        print(f"  {tf:<6} {sym:<9} {a['n']:>5} {a['win']:>5.1f}% {a['gross']:>+8.3f} "
              f"{a['net']:>+9.3f} [{a['lo']:+.3f},{a['hi']:+.3f}] {a['cost']:>7.3f}  {oos}")
    print()

print("  Positive NET anywhere?")
win = [(tf, s, v[0]) for (tf, s), v in rows.items() if v[0] and v[0]["net"] > 0]
if win:
    for tf, s, a in sorted(win, key=lambda x: -x[2]["net"]):
        flag = "CI clears zero" if a["lo"] > 0 else "CI crosses zero"
        print(f"    {tf} {s}: {a['net']:+.3f}R  ({flag})")
else:
    print("    none — every instrument/timeframe pair is negative after cost")
