"""Long-history tests for BTC and gold, with the same honesty rules as the NSE test.

For each idea a small set of variants is fixed here, in advance. Every variant is
run on the whole history; the best one is CHOSEN on the earlier 70% of the time
and JUDGED only on the later 30%, which it never saw. The chosen variant is then:
    - compared with 300 coin flips that use its own entries, stops, targets and
      holding times (lab.backtest.baseline) on the later 30%, and
    - re-run unchanged on a second market (BTC ideas on ETH; gold on Yahoo's
      gold futures, a different source), as a check that it is not one chart's luck.

Passes only if, on the later 30%: average R after costs > 0, the 95% range of the
average stays above 0, and fewer than 5% of coin flips do as well. Results go to
webui/research/results.json (git-ignored with the data) for the panel.
"""
import importlib
import json
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from lab import backtest
from . import store

OUT = Path(__file__).resolve().parent / "data" / "results.json"
SPLIT = 0.70
from lab.data import DEFAULT_FEE as FEE   # one cost setting (lab.data); read when the tests run


def _strat(name):
    return importlib.import_module(f"lab.strategies.{name}")


def _atr(df, n=14):
    h, l, c = df["high"], df["low"], df["close"]
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    return tr.rolling(n).mean()


# ---------------------------------------------------------------- idea: funding-rate extremes
def funding_signals(df, p, funding):
    """When the 8h funding rate is in its trailing 90-day extreme, trade against the crowd
    (contrarian) or with it (follow). Stop atr_mult x ATR; hold up to max_bars."""
    f = funding["rate"]
    rank = f.rolling(270, min_periods=90).apply(lambda x: (x[:-1] < x[-1]).mean(), raw=True)
    # funding prints at 00/08/16 UTC, known at that moment; act at the close of the bar that opens then
    rank.index = rank.index.floor("min")
    r = rank[~rank.index.duplicated(keep="last")].reindex(df.index)
    side = np.where(r >= p["q"], -1, np.where(r <= 1 - p["q"], 1, 0)) * (1 if p["mode"] == "contrarian" else -1)
    atr = _atr(df)
    out = pd.DataFrame(index=df.index)
    out["side"] = side
    out["stop"] = df["close"] - np.sign(side) * atr * p["atr_mult"]
    out.loc[out["side"] == 0, "stop"] = np.nan
    out["target"] = np.nan
    return out


# ---------------------------------------------------------------- ideas and their fixed variants
def ideas():
    btc_trend = [("ema_trend", tf, {"fast": f, "slow": s}) for tf in ("4h", "1d") for f, s in ((20, 50), (50, 200))] + \
                [("donchian_breakout", tf, {"lookback": lb}) for tf in ("4h", "1d") for lb in (20, 55)]
    gold_sess = [("london_breakout", "15m", dict(range_start=a, range_end=b, entry_until=e, flat_at=x, rr=rr))
                 for (a, b, e, x) in ((7, 8, 12, 16), (13.5, 14.5, 17, 20)) for rr in (1.0, 1.5, 2.0)]
    gold_trend = [("ema_trend", tf, {"fast": f, "slow": s}) for tf in ("4h", "1d") for f, s in ((20, 50), (50, 200))]
    funding = [("funding", "4h", {"q": q, "max_bars": mb, "mode": m, "atr_mult": 2.0})
               for q in (0.90, 0.97) for mb in (6, 18) for m in ("contrarian", "follow")]
    pd_variants = [(None, "1h", {"atr_mult": a, "rr": rr, "filter": f})
                   for a in (1.0, 2.0) for rr in (1.5, 3.0) for f in ("trend", "none")]
    also = ["SOLUSDT", "XRPUSDT", "PAXGUSDT"]
    return [
        {"key": "pd_bull", "name": "Bullish: previous-day high break (1h, busy hours)", "market": "BTCUSDT",
         "check": "ETHUSDT", "also": also, "fee": FEE["crypto"],
         "variants": [("pd_bull", tf, p) for _, tf, p in pd_variants]},
        {"key": "pd_bear", "name": "Bearish: previous-day low break (1h, busy hours)", "market": "BTCUSDT",
         "check": "ETHUSDT", "also": also, "fee": FEE["crypto"],
         "variants": [("pd_bear", tf, p) for _, tf, p in pd_variants]},
        {"key": "btc_trend", "name": "BTC trend-following (4h, daily)", "market": "BTCUSDT", "check": "ETHUSDT",
         "fee": FEE["crypto"], "variants": btc_trend},
        {"key": "btc_funding", "name": "BTC funding-rate extremes", "market": "BTCUSDT", "check": "ETHUSDT",
         "fee": FEE["crypto"], "variants": funding},
        {"key": "gold_sessions", "name": "Gold London / New York opening-range breakout", "market": "PAXGUSDT",
         "check": "XAUUSD", "fee": FEE["gold"], "variants": gold_sess, "weekdays_only": True},
        {"key": "gold_trend", "name": "Gold trend-following (4h, daily)", "market": "PAXGUSDT", "check": "XAUUSD",
         "fee": FEE["gold"], "variants": gold_trend, "weekdays_only": True},
    ]


def _frame(market, tf, weekdays_only):
    if market == "XAUUSD":                                       # second source: Yahoo gold futures
        from lab import data
        bars = {"15m": 6000, "1h": 6000, "4h": 3000, "1d": 3000}[tf]
        df, _ = data.load("XAUUSD", "1h" if tf == "4h" else tf, bars)
        if tf == "4h":
            df = df.resample("4h").agg({"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna()
    else:
        df = store.load(f"{market}_{tf}")
    if weekdays_only:
        df = df[df.index.dayofweek < 5]
    return df


def _signals(strategy, df, params, market):
    if strategy == "funding":
        fund = store.load(f"{market}_funding")
        p = dict(params)
        return funding_signals(df, p, fund), p["max_bars"]
    S = _strat(strategy)
    p = dict(S.PARAMS, **params)
    sig = S.signals(df, p)
    return sig, p["max_bars"]


def _run(strategy, tf, params, market, fee, weekdays_only):
    df = _frame(market, tf, weekdays_only)
    sig, mb = _signals(strategy, df, params, market)
    trades = backtest.simulate(df, sig, mb, fee)
    cut_t = df.index[int(len(df) * SPLIT)]
    cut_ms = int(cut_t.timestamp() * 1000)
    early = [t for t in trades if t["entry_time"] < cut_ms]
    late = [t for t in trades if t["entry_time"] >= cut_ms]
    return df, trades, early, late, cut_t


def _m(trades):
    m = backtest.metrics(trades)
    return {k: (round(v, 4) if isinstance(v, float) else v) for k, v in m.items()
            if k in ("n", "win_pct", "avg_net", "avg_gross", "total_net", "ci_low", "ci_high", "max_dd")}


def _label(strategy, tf, params):
    return f"{strategy} {tf} " + ", ".join(f"{k}={v}" for k, v in params.items())


def run_idea(idea, log=print):
    rows = []
    for strategy, tf, params in idea["variants"]:
        try:
            df, trades, early, late, cut_t = _run(strategy, tf, params, idea["market"], idea["fee"], idea.get("weekdays_only"))
        except Exception as e:
            log(f"  {_label(strategy, tf, params)}: {e.__class__.__name__}: {e}")
            continue
        rows.append({"label": _label(strategy, tf, params), "strategy": strategy, "tf": tf, "params": params,
                     "early": _m(early), "late": _m(late), "split": cut_t.isoformat(),
                     "from": df.index[0].isoformat(), "to": df.index[-1].isoformat(), "_late": late, "_df": df})
        log(f"  {rows[-1]['label']:60} early n={rows[-1]['early'].get('n', 0):4} {rows[-1]['early'].get('avg_net', 0):+.3f}R"
            f" | later n={rows[-1]['late'].get('n', 0):4} {rows[-1]['late'].get('avg_net', 0):+.3f}R")
    ok = [r for r in rows if r["early"].get("n", 0) >= 30]
    if not ok:
        return {"key": idea["key"], "name": idea["name"], "verdict": "few", "variants": [_clean(r) for r in rows]}
    pick = max(ok, key=lambda r: r["early"]["avg_net"])
    late = pick["late"]
    p_beat = None
    if late.get("n", 0) >= 5:
        b = backtest.baseline(pick["_df"], pick["_late"], idea["fee"])
        p_beat = round(float((b["dist"] >= late["avg_net"]).mean()), 3) if b else None
    # second market, same variant, whole history
    chk = None
    try:
        _, tr2, e2, l2, _ = _run(pick["strategy"], pick["tf"], pick["params"], idea["check"], idea["fee"], idea.get("weekdays_only"))
        chk = {"market": idea["check"], "all": _m(tr2), "late": _m(l2)}
    except Exception as e:
        chk = {"market": idea["check"], "error": f"{e.__class__.__name__}: {e}"}
    # further markets (Delta trades them all at the same cost): the picked variant, unchanged
    also = []
    for mk in idea.get("also", []):
        try:
            dfa, tra, ea, la, _ = _run(pick["strategy"], pick["tf"], pick["params"], mk, idea["fee"], idea.get("weekdays_only"))
            pa = None
            if len(la) >= 5:
                ba = backtest.baseline(dfa, la, idea["fee"])
                ma = backtest.metrics(la)
                pa = round(float((ba["dist"] >= ma["avg_net"]).mean()), 3) if ba else None
            also.append({"market": mk, "all": _m(tra), "late": _m(la), "p_random_beats": pa})
        except Exception as e:
            also.append({"market": mk, "error": f"{e.__class__.__name__}: {e}"})
    passed = (late.get("n", 0) >= 30 and late["avg_net"] > 0 and late["ci_low"] > 0
              and p_beat is not None and p_beat < 0.05)
    holds = bool(chk and chk.get("all", {}).get("avg_net", -1) > 0)
    verdict = ("passes" if passed and holds else "passes_one_market" if passed else
               "fails" if late.get("n", 0) >= 30 else "few")
    log(f"  PICKED {pick['label']} -> later {late.get('avg_net', 0):+.3f}R n={late.get('n')} "
        f"range {late.get('ci_low', 0):+.2f}..{late.get('ci_high', 0):+.2f} coinflip p={p_beat} "
        f"| {idea['check']}: {chk.get('all', {}).get('avg_net', 'n/a')} -> {verdict}")
    return {"key": idea["key"], "name": idea["name"], "market": idea["market"], "fee": idea["fee"],
            "picked": _clean(pick), "p_random_beats": p_beat, "check": chk, "also": also, "verdict": verdict,
            "variants": [_clean(r) for r in rows]}


def _clean(r):
    return {k: v for k, v in r.items() if not k.startswith("_")}


def run_all(log=print):
    t0 = time.time()
    out = {"run_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "ideas": []}
    for idea in ideas():
        log(f"== {idea['name']}")
        out["ideas"].append(run_idea(idea, log))
    out["seconds"] = round(time.time() - t0)
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps(out, indent=1, default=str))
    return out


def results():
    return json.loads(OUT.read_text()) if OUT.exists() else None


VERDICT_TEXT = {"passes": "passes, on two markets", "passes_one_market": "passes on this market only",
                "fails": "not shown to work", "few": "too few trades to judge"}


def for_key(key):
    """A short summary of the long-history tests for one instrument, for the panel."""
    res = results()
    k = (key or "").upper()
    prefix = "btc_" if k.startswith("BTC") else "gold_" if k.startswith(("XAU", "GOLD", "PAXG")) else None
    if not res or not prefix:
        return None
    out = []
    for i in res["ideas"]:
        if not i["key"].startswith(prefix):
            continue
        late = (i.get("picked") or {}).get("late", {})
        out.append({"name": i["name"], "verdict": i["verdict"], "text": VERDICT_TEXT.get(i["verdict"], i["verdict"]),
                    "n": late.get("n"), "avg_r": late.get("avg_net"), "p_random": i.get("p_random_beats"),
                    "since": ((i.get("picked") or {}).get("split") or "")[:10]})
    return {"run_at": res["run_at"], "ideas": out}


REPLAY_SNAPS = {
    "BTC-USD": {"symbol": "BTCUSD", "resolved": "BTCUSDT", "indian": False, "mcx": False, "key": "BTC-USD"},
    "XAUUSD": {"symbol": "XAUUSD", "resolved": "PAXGUSDT", "indian": False, "mcx": False, "key": "XAUUSD"},
    "NIFTY": {"symbol": "NIFTY", "resolved": "^NSEI", "indian": True, "mcx": False, "key": "NIFTY"},
    "BANKNIFTY": {"symbol": "BANKNIFTY", "resolved": "^NSEBANK", "indian": True, "mcx": False, "key": "BANKNIFTY"},
    "SENSEX": {"symbol": "SENSEX", "resolved": "^BSESN", "indian": True, "mcx": False, "key": "SENSEX"},
}


def build_replays(log=print):
    """The planner/confirmation replay on years of stored history, for the panel's confirmation."""
    from sentiment import confirm
    for key, snap in REPLAY_SNAPS.items():
        try:
            confirm.build_long(key, snap, log)
        except Exception as e:
            log(f"[confirm] {key}: {e.__class__.__name__}: {e}")


def _loop(log=print):
    """Once a day (after 00:30 UTC, or at start-up if the last run is older than a day):
    top up the stored history, then re-run every test."""
    import threading  # noqa: F401  (thread started by start_background)
    while True:
        try:
            res = results()
            last = datetime.fromisoformat(res["run_at"]) if res else None
            now = datetime.now(timezone.utc)
            due = last is None or (now - last).total_seconds() > 86400 or \
                (now.date() > last.date() and (now.hour, now.minute) >= (0, 30))
            if due:
                store.update_all(log=log)
                run_all(log=lambda *a: None)
                build_replays(log)
                log(f"[research] re-tested BTC and gold on {now:%Y-%m-%d}")
        except Exception as e:
            log(f"[research] {e.__class__.__name__}: {e}")
        time.sleep(600)


def start_background():
    import threading
    threading.Thread(target=_loop, name="research-retest", daemon=True).start()


if __name__ == "__main__":
    run_all()
