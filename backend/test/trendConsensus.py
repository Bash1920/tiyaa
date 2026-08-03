"""Does agreement among the trend reads predict anything?

The app computes five DIRECTIONAL trend reads and one regime read, shows one of
them, and the one it shows is the most lagging. Before putting a "4 of 5 agree"
tally on screen, measure whether that number is worth anything — otherwise the
panel becomes a confidence generator the data does not support.

Directional reads scored against the trade side:
  1 SMA20 vs SMA50 cross     (what the checklist uses today)
  2 higher-timeframe bias
  3 EMA21 + slope
  4 SMC structure bias
  5 raw price change over 72 bars

Regime (ADX trending/ranging) is context, not a vote, and is reported separately.

  ml/venv/bin/python backend/test/trendConsensus.py
"""
import sys; sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, urllib.request, math
import indicators, patterns as pat, market_state, smc, ema_signal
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


def checks_without_trend(s):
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


rows = []
for sym in ["BTC-USD", "ETH-USD", "XAUUSD", "SOL-USD"]:
    cd = json.loads(urllib.request.urlopen(
        f"http://localhost:3000/api/v1/market-data/{sym}?timeframe=1h&limit=1000", timeout=60).read())["data"]
    df = indicators.add_all(build_dataframe(cd))
    closes = [c["close"] for c in cd]
    for i in range(80, len(df) - 1):
        sub = df.iloc[:i + 1]
        s = generate_signal(sub, pat.detect_candlestick_patterns(sub),
                            pat.find_support_resistance(sub),
                            market_state.detect_state(sub), _higher_tf_bias(sub))
        if s["signal"] not in ("BUY", "SELL"): continue
        ind = s.get("indicators") or {}
        atr = ind.get("atr")
        if not atr or atr <= 0: continue
        side = s["signal"]
        px = closes[i]

        # --- the five directional reads -------------------------------------
        votes = {}
        a, b = ind.get("sma_20"), ind.get("sma_50")
        votes["sma_cross"] = None if (a is None or b is None) else \
            ((side == "BUY" and a > b) or (side == "SELL" and a <= b))

        htf = _higher_tf_bias(sub)
        votes["htf_bias"] = None if htf not in ("BUY", "SELL") else (htf == side)

        try:
            e = ema_signal.analyse(sub, "1h")
            votes["ema_slope"] = ema_signal.agrees_with(e, side) if e.get("ok") else None
        except Exception:
            votes["ema_slope"] = None

        try:
            st = smc.analyse(sub)
            votes["smc"] = smc.agrees_with(st, side) if st.get("bias") in ("bullish", "bearish") else None
        except Exception:
            votes["smc"] = None

        roc = (100 * (px - closes[i - 72]) / closes[i - 72]) if i - 72 >= 0 else None
        votes["price_72"] = None if roc is None else ((side == "BUY" and roc > 0) or (side == "SELL" and roc <= 0))

        ms = market_state.detect_state(sub)
        rows.append({
            "sym": sym, "pos": i / len(df), "side": side, "votes": votes,
            "regime": ms.get("state"),
            "checks": checks_without_trend(s),
            "R": sim(cd[i + 1:], side, px, float(atr)),
        })

print(f"\n  {len(rows)} directional signals, 1h, 4 instruments\n")

READS = ["sma_cross", "htf_bias", "ema_slope", "smc", "price_72"]

print("═══ EACH READ ALONE — expectancy when it agrees vs disagrees ═══")
for k in READS:
    ag = stat([r["R"] for r in rows if r["votes"][k] is True])
    di = stat([r["R"] for r in rows if r["votes"][k] is False])
    print(f"  {k:<11} agrees    {f(ag)}")
    print(f"  {'':<11} disagrees {f(di)}")
    print()

print("═══ CONSENSUS — how many of 5 agree with the trade ═══")
def tally(r):
    return sum(1 for k in READS if r["votes"][k] is True)

for n in range(0, 6):
    sel = [r for r in rows if tally(r) == n]
    print(f"  {n} of 5 agree   {f(stat([r['R'] for r in sel]))}")
print()

print("═══ CONSENSUS, walk-forward 60/40 (does the ranking survive?) ═══")
for n in range(0, 6):
    IS = stat([r["R"] for r in rows if tally(r) == n and r["pos"] < 0.60])
    OS = stat([r["R"] for r in rows if tally(r) == n and r["pos"] >= 0.60])
    print(f"  {n} of 5   IS {f(IS)}")
    print(f"  {'':<8} OS {f(OS)}")
print()

print("═══ Does consensus rank monotonically? (correlation of tally vs R) ═══")
pairs = [(tally(r), r["R"]) for r in rows]
mt = sum(p[0] for p in pairs) / len(pairs)
mr = sum(p[1] for p in pairs) / len(pairs)
cov = sum((t - mt) * (R - mr) for t, R in pairs)
den = (sum((t - mt) ** 2 for t, _ in pairs) ** .5) * (sum((R - mr) ** 2 for _, R in pairs) ** .5)
print(f"  Pearson r between (number agreeing) and (R outcome): {cov/den:+.4f}")
print("  (near zero = the tally carries no information about the outcome)")
print()

print("═══ Within current TAKEs only ═══")
takes = [r for r in rows if (sum(r["checks"].values()) + (1 if r["votes"]["sma_cross"] else 0)) >= 6
         and r["votes"]["sma_cross"]]
print(f"  {len(takes)} TAKEs")
for n in range(0, 6):
    print(f"  {n} of 5 agree   {f(stat([r['R'] for r in takes if tally(r) == n]))}")
print()
print("═══ Regime context ═══")
for st in ("trending", "ranging"):
    print(f"  {st:<9} {f(stat([r['R'] for r in rows if r['regime'] == st]))}")
