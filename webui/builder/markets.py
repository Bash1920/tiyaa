"""Test one strategy, unchanged, on each of the six Delta markets: what passed and where.

History: Binance's twins of the Delta perpetuals (years of data, stored by research.store).
XAUTUSD and PAXGUSD are both gold and share PAX Gold's history, so gold counts once.
For each market, with the strategy's own settings (nothing is tuned here):
  - trades over the whole history; judged only on the most recent 30% of the time
  - passes on a market if, on that 30%: at least 30 trades, average R after costs > 0,
    the 95% range of the average stays above 0, and fewer than 5% of 300 coin flips
    with the same entries, stops, targets and holding times do as well
  - "passes overall" if it passes on at least two different histories
These are descriptions of the past, not forecasts.
"""
import importlib
import json
import threading
import time
from pathlib import Path

from lab import backtest
from lab.data import DEFAULT_FEE

HERE = Path(__file__).resolve().parent
OUT = HERE / "results"
PAIRS = {"BTCUSD": "BTCUSDT", "ETHUSD": "ETHUSDT", "SOLUSD": "SOLUSDT", "XRPUSD": "XRPUSDT",
         "XAUTUSD": "PAXGUSDT", "PAXGUSD": "PAXGUSDT"}
SPLIT = 0.70
_running: dict = {}
_lock = threading.Lock()


def _fee(pair):
    return DEFAULT_FEE["gold" if pair == "PAXGUSDT" else "crypto"]


def _m(trades):
    m = backtest.metrics(trades)
    return {k: (round(v, 4) if isinstance(v, float) else v) for k, v in m.items()
            if k in ("n", "win_pct", "avg_net", "total_net", "ci_low", "ci_high", "max_dd")}


def _one(mod, p, tf, pair):
    from research import store
    df = store.load(f"{pair}_{tf}")
    if df is None or len(df) < 500:
        return {"error": f"no {tf} history stored for {pair}"}
    sig = mod.signals(df.copy(), dict(p)).reindex(df.index)
    fee = _fee(pair)
    trades = backtest.simulate(df, sig, int(p.get("max_bars", 30)), fee)
    cut_t = df.index[int(len(df) * SPLIT)]
    cut_ms = int(cut_t.timestamp() * 1000)
    late = [t for t in trades if t["entry_time"] >= cut_ms]
    ml = _m(late)
    pb = None
    if len(late) >= 5:
        b = backtest.baseline(df, late, fee)
        pb = round(float((b["dist"] >= ml["avg_net"]).mean()), 3) if b else None
    if ml.get("n", 0) < 30:
        v = "few"
    elif ml["avg_net"] > 0 and ml["ci_low"] > 0 and pb is not None and pb < 0.05:
        v = "passes"
    else:
        v = "fails"
    return {"all": _m(trades), "late": ml, "p_random_beats": pb, "verdict": v, "fee": fee,
            "from": df.index[0].isoformat()[:10], "split": cut_t.isoformat()[:10], "to": df.index[-1].isoformat()[:10]}


def run(key: str) -> dict:
    mod = importlib.reload(importlib.import_module(f"lab.strategies.{key}"))
    p = dict(getattr(mod, "PARAMS", {}))
    p.setdefault("max_bars", 30)
    tf = getattr(mod, "TIMEFRAME", "1h")
    res = {"key": key, "name": getattr(mod, "NAME", key), "timeframe": tf, "params": p, "at": int(time.time() * 1000),
           "markets": {}}
    done = {}
    for mk, pair in PAIRS.items():
        if pair not in done:
            try:
                done[pair] = _one(mod, p, tf, pair)
            except Exception as e:
                done[pair] = {"error": f"{e.__class__.__name__}: {e}"[:300]}
        res["markets"][mk] = {"history": pair, **done[pair]}
    passed = {v["history"] for v in res["markets"].values() if v.get("verdict") == "passes"}
    res["passes_on"] = sorted(passed)
    res["overall"] = "passes" if len(passed) >= 2 else "passes_one_market" if passed else "fails"
    OUT.mkdir(exist_ok=True)
    (OUT / f"{key}.json").write_text(json.dumps(res, indent=1))
    return res


def start(key: str) -> bool:
    """Run in the background; False if already running."""
    with _lock:
        if _running.get(key):
            return False
        _running[key] = time.time()

    def go():
        try:
            run(key)
        except Exception as e:
            OUT.mkdir(exist_ok=True)
            (OUT / f"{key}.json").write_text(json.dumps({"key": key, "error": f"{e.__class__.__name__}: {e}"[:400],
                                                         "at": int(time.time() * 1000)}))
        finally:
            with _lock:
                _running.pop(key, None)

    threading.Thread(target=go, name=f"markets-{key}", daemon=True).start()
    return True


def get(key: str) -> dict | None:
    f = OUT / f"{key}.json"
    r = json.loads(f.read_text()) if f.exists() else None
    if _running.get(key):
        r = dict(r or {}, running=True, started=int(_running[key] * 1000))
    return r


def eligible(key: str, market: str) -> tuple:
    """May this strategy run automatically on this market? (passes there and on one other history)"""
    r = get(key)
    if not r or "markets" not in r:
        return False, "not tested on the six markets yet"
    m = r["markets"].get(market, {})
    if r.get("overall") == "passes" and m.get("verdict") == "passes":
        return True, f"passes on {market} and {len(r['passes_on']) - 1} other market(s)"
    if m.get("verdict") == "passes":
        return False, f"passes on {market} only: needs a second market too"
    return False, {"few": "too few trades to judge", "fails": "not shown to work"}.get(m.get("verdict"), "not tested") + \
        f" on {market}"


def forget(key: str):
    f = OUT / f"{key}.json"
    if f.exists():
        f.unlink()
