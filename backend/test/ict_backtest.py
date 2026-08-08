"""Backtest the ICT 2022 model with PENDING-ORDER semantics.

An ICT setup is not a market order. The sequence completes, then a limit order
rests at the FVG and one of three things happens:

    FILLED    price returns into the gap -> the trade is live, run to target/stop
    EXPIRED   price never returns within MAX_BARS_SINCE -> no trade, no cost
    VOIDED    stop or target level is breached before the entry fills -> no trade

Simulating entry at the FVG price the moment the setup appears would count
trades that never actually filled, which flatters every result.

  ml/venv/bin/python backend/test/ict_backtest.py
"""
import sys
sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, math, urllib.request
import ict_signal
from analyze_chart import build_dataframe

FEE_PCT = 0.10
MAX_HOLD = 60            # bars allowed AFTER the fill
SYMBOLS = ["BTC-USD", "ETH-USD", "XAUUSD", "NIFTY"]
TFS = ["15m", "1h", "4h"]
HOURS = {"15m": 0.25, "1h": 1.0, "4h": 4.0}


def med(xs):
    s = sorted(xs); n = len(s)
    return None if not n else (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2)


def stat(pairs):
    n = len(pairs)
    if n < 15:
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
        return "(too few fills)"
    return (f"n={s['n']:<4} win {s['win']:5.1f}%  gross {s['gross']:+.3f}R  "
            f"NET {s['net']:+.3f}R [{s['lo']:+.3f},{s['hi']:+.3f}]  cost {s['cost']:.3f}R")


def run(sym, tf):
    cd = json.loads(urllib.request.urlopen(
        f"http://localhost:3000/api/v1/market-data/{sym}?timeframe={tf}&limit=1000",
        timeout=60).read())["data"]
    if len(cd) < 200:
        return None, None, f"only {len(cd)} bars"
    df = build_dataframe(cd)
    n = len(df)

    seen = set()
    detected = filled = expired = voided = 0
    pairs, oos, sessions, bars_to_fill = [], [], {}, []

    for i in range(80, n - 1):
        st = ict_signal.find_setup(df.iloc[:i + 1])
        if not st or "side" not in st:
            continue
        key = (st["sweep_index"], st["displacement_index"], st["side"])
        if key in seen:
            continue
        seen.add(key)
        detected += 1

        side, entry, stop, target = st["side"], st["entry"], st["stop"], st["target"]
        risk = abs(entry - stop)
        if risk <= 0:
            continue
        rr = abs(target - entry) / risk
        cost = FEE_PCT / (100 * risk / entry)

        # --- wait for the limit order to fill -------------------------------
        # Three outcomes, counted separately. An earlier version tested a
        # RUNNING total ("if voided") to decide whether this particular setup
        # had voided, so once any setup voided every later unfilled one was
        # miscounted — expired and voided came out identical in every row.
        fill_at = None
        was_voided = False
        deadline = min(i + 1 + ict_signal.MAX_BARS_SINCE, n)
        for j in range(i + 1, deadline):
            hi, lo = float(df["high"].iloc[j]), float(df["low"].iloc[j])
            # stop/target breached before the fill voids the setup
            if side == "BUY" and (lo <= stop or hi >= target): was_voided = True; break
            if side == "SELL" and (hi >= stop or lo <= target): was_voided = True; break
            if (lo <= entry <= hi):
                fill_at = j
                break
        if fill_at is None:
            if was_voided:
                voided += 1
            else:
                expired += 1
            continue
        filled += 1
        bars_to_fill.append(fill_at - i)

        # --- run the filled trade -------------------------------------------
        R = 0.0
        for j in range(fill_at + 1, min(fill_at + 1 + MAX_HOLD, n)):
            hi, lo = float(df["high"].iloc[j]), float(df["low"].iloc[j])
            if side == "BUY":
                if lo <= stop: R = -1.0; break
                if hi >= target: R = rr; break
            else:
                if hi >= stop: R = -1.0; break
                if lo <= target: R = rr; break
        pairs.append((R, cost))
        sessions.setdefault(st["session"], []).append((R, cost))
        if i / n >= 0.60:
            oos.append((R, cost))

    return (dict(detected=detected, filled=filled, expired=expired, voided=voided,
                 pairs=pairs, oos=oos, sessions=sessions,
                 med_fill=med(bars_to_fill)), None, None)


print(f"\n  ICT 2022 · pending-order fills · fee {FEE_PCT}%\n")
all_sessions = {}
for tf in TFS:
    print(f"  ══ {tf} ══")
    tot, tot_oos = [], []
    for sym in SYMBOLS:
        try:
            r, _, err = run(sym, tf)
        except Exception as e:
            print(f"    {sym:<9} error: {str(e)[:55]}"); continue
        if err:
            print(f"    {sym:<9} {err}"); continue
        tot += r["pairs"]; tot_oos += r["oos"]
        for k, v in r["sessions"].items():
            all_sessions.setdefault(k, []).extend(v)
        fillpct = 100 * r["filled"] / max(1, r["detected"])
        print(f"    {sym:<9} detected {r['detected']:<4} filled {r['filled']:<4} "
              f"({fillpct:.0f}%)  expired {r['expired']:<4} voided {r['voided']:<4} "
              f"| {f(stat(r['pairs']))}")
    print(f"    {'ALL':<9} {f(stat(tot))}")
    print(f"    {'  OOS':<9} {f(stat(tot_oos))}")
    print()

print("  ══ by session (tagged, never filtered) ══")
for k in ("asian", "london_kz", "london", "ny_kz", "newyork", "off"):
    if k in all_sessions:
        print(f"    {k:<10} {f(stat(all_sessions[k]))}")
