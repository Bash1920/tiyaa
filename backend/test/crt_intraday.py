"""CRT + TBS win rate by timeframe, with time-to-resolution — the intraday test.

Win rate alone decides nothing: a high hit rate at poor R:R still loses. Both are
reported, plus how long a setup takes to resolve, because "intraday" means the
trade has to finish inside a session.
"""
import sys
sys.path.insert(0, "/Users/gauravghosh/adirah-replica/ml")
import json, math, urllib.request
import crt_signal
from analyze_chart import build_dataframe

FEE_PCT = 0.10
MAX_BARS = 32
SYMBOLS = ["BTC-USD", "ETH-USD", "XAUUSD", "NIFTY"]
PAIRS = [("15m", "1h"), ("1h", "4h"), ("4h", "1D")]
HOURS = {"15m": 0.25, "1h": 1.0, "4h": 4.0}


def med(xs):
    s = sorted(xs); n = len(s)
    return None if not n else (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2)


def run(sym, ltf, htf_rule):
    try:
        cd = json.loads(urllib.request.urlopen(
            f"http://localhost:3000/api/v1/market-data/{sym}?timeframe={ltf}&limit=1000",
            timeout=60).read())["data"]
    except Exception as e:
        return None, str(e)[:60]
    if len(cd) < 200:
        return None, f"only {len(cd)} bars"
    df = build_dataframe(cd)
    htf = crt_signal.resample_htf(df, htf_rule)
    if len(htf) < 5:
        return None, "too few HTF candles"

    wins = losses = expired = 0
    nets, bars_taken, rrs = [], [], []
    for k in range(2, len(htf)):
        st = crt_signal.find_setup(htf.iloc[:k])
        if not st or "side" not in st:
            continue
        fut = df[df.index > htf.index[k - 1]].iloc[:MAX_BARS]
        if len(fut) < 2:
            continue
        side, entry, stop, target = st["side"], st["entry"], st["stop"], st["target"]
        risk = abs(entry - stop)
        if risk <= 0:
            continue
        rr = abs(target - entry) / risk
        cost = FEE_PCT / (100 * risk / entry)
        R, nb = 0.0, len(fut)
        for j, (_, b) in enumerate(fut.iterrows(), start=1):
            hi, lo = float(b["high"]), float(b["low"])
            hit_stop = lo <= stop if side == "BUY" else hi >= stop
            hit_tgt = hi >= target if side == "BUY" else lo <= target
            if hit_stop: R, nb = -1.0, j; break
            if hit_tgt: R, nb = rr, j; break
        if R > 0: wins += 1
        elif R < 0: losses += 1
        else: expired += 1
        nets.append(R - cost); bars_taken.append(nb); rrs.append(rr)

    n = len(nets)
    if n < 15:
        return None, f"only {n} setups"
    mu = sum(nets) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in nets) / (n - 1)) if n > 1 else 0
    se = sd / math.sqrt(n)
    return dict(n=n, wins=wins, losses=losses, expired=expired,
                win_pct=100 * wins / n,
                win_excl_exp=100 * wins / max(1, wins + losses),
                net=mu, lo=mu - 1.96 * se, hi=mu + 1.96 * se,
                med_bars=med(bars_taken), med_rr=med(rrs)), None


print(f"\n  CRT + TBS · win rate and time to resolve · fee {FEE_PCT}%\n")
for ltf, htf_rule in PAIRS:
    print(f"  ══ {ltf} entries / {htf_rule} range ══")
    print(f"    {'':<9} {'n':>4} {'win%':>6} {'w/l%':>6} {'W':>4} {'L':>4} {'exp':>4} "
          f"{'NET':>8} {'medRR':>6} {'bars':>5} {'hours':>6}")
    for sym in SYMBOLS:
        r, err = run(sym, ltf, htf_rule)
        if not r:
            print(f"    {sym:<9} — {err}")
            continue
        hrs = r["med_bars"] * HOURS[ltf]
        print(f"    {sym:<9} {r['n']:>4} {r['win_pct']:>5.1f}% {r['win_excl_exp']:>5.1f}% "
              f"{r['wins']:>4} {r['losses']:>4} {r['expired']:>4} "
              f"{r['net']:>+8.3f} {r['med_rr']:>6.2f} {r['med_bars']:>5.0f} {hrs:>5.1f}h")
    print()
