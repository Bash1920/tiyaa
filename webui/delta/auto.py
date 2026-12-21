"""Automatic trading: runs a Strategy Lab strategy on Delta's own 1h candles and sends its
signals through the engine (same limits, stop on Delta, kill switch).

Gate: a strategy can be switched on only if Tiyaa's long-history test says it "passes"
(research/data/results.json, verdict "passes": positive on the later 30% it never saw,
beats coin flips, and holds on a second market). Live is locked in the engine as well.
"""
import hashlib
import importlib
import threading
import time
from datetime import datetime, timezone

import pandas as pd

from . import engine
from .client import Client, DeltaError

TF = "1h"
TF_S = 3600
POLL_S = 30
_started = False


def _verdict(strategy: str):
    try:
        from research import tests
        res = tests.results() or {}
    except Exception:
        return None, "no test results yet"
    found = []
    for i in res.get("ideas", []):
        picked = (i.get("picked") or {}).get("strategy")
        if picked == strategy:          # the verdict belongs to the strategy the test picked
            found.append((i.get("verdict"), f"{tests.VERDICT_TEXT.get(i.get('verdict'), i.get('verdict'))} "
                                            f"({i.get('name')})"))
        elif any(v.get("strategy") == strategy for v in i.get("variants", [])):
            found.append(("fails", f"tested, not picked ({i.get('name')})"))
    if not found:
        return None, "not tested by Tiyaa's long-history test"
    best = next((f for f in found if f[0] == "passes"), found[0])
    return best[0], "; ".join(t for _, t in found)


def candidates() -> list:
    """Strategies that could run automatically, with their test verdict."""
    out = []
    from lab import registry
    for s in registry.list_strategies():
        v, text = _verdict(s["key"])
        out.append({"key": s["key"], "name": s.get("name", s["key"]), "verdict": v, "verdict_text": text,
                    "eligible": v == "passes"})
    return out


def set_auto(env: str, strategy: str, market: str, on: bool) -> dict:
    market = market.strip().upper()
    if on:
        v, text = _verdict(strategy)
        if v != "passes":
            raise ValueError(f"{strategy} cannot run automatically: {text}. Only a strategy that passes the "
                             f"long-history test can be switched on.")
        if env == "live" and engine.LIVE_LOCKED:
            raise ValueError("Live trading is locked.")
        if market not in engine.MARKETS:
            raise ValueError(f"{market} is not one of the six markets.")
    with engine._lock:
        s = engine._load()
        a = engine._envs(s, env)["auto"]
        k = f"{strategy}|{market}"
        if on:
            a[k] = {"on": True, "since": datetime.now(timezone.utc).isoformat(timespec="seconds"), "last_bar": None}
        else:
            a.pop(k, None)
        engine._save(s)
    engine._log({"env": env, "event": "auto", "strategy": strategy, "market": market, "on": bool(on)})
    return engine.settings(env)["auto"]


def _candles(c: Client, sym: str, bars: int = 400) -> pd.DataFrame:
    end = int(time.time())
    r = c.get("/v2/history/candles", {"resolution": TF, "symbol": sym, "start": end - bars * TF_S, "end": end},
              auth=False)["result"]
    df = pd.DataFrame(r)
    df.index = pd.to_datetime(df["time"], unit="s", utc=True)
    df = df.sort_index()[["open", "high", "low", "close", "volume"]].astype(float)
    return df[df.index + pd.Timedelta(seconds=TF_S) <= pd.Timestamp.now(tz="UTC")]     # completed bars only


def step(env: str, strategy: str, market: str, cfg: dict) -> str | None:
    """Act on the latest completed bar once. Returns what happened, or None if nothing new."""
    c = Client(env)
    df = _candles(c, market)
    if len(df) < 100:
        return "not enough candles"
    bar = df.index[-1].isoformat()
    if cfg.get("last_bar") == bar:
        return None
    mod = importlib.import_module(f"lab.strategies.{strategy}")
    p = dict(mod.PARAMS)
    sig = mod.signals(df, p)
    last = sig.iloc[-1]
    acct = engine.account(env)
    pos = next((x for x in acct["positions"] if x["symbol"] == market), None)
    what = "no signal"
    opened = cfg.get("opened_bar")
    held = (df.index[-1] - pd.Timestamp(opened)).total_seconds() / TF_S if opened and pos else 0
    if pos and (bool(last.get("exit", False)) or held >= p.get("max_bars", 10 ** 9)):
        r = engine.close(env, market, reason=f"auto:{strategy}")
        what = f"closed ({r['status']})"
        cfg["opened_bar"] = None
    elif not pos and int(last.get("side", 0) or 0) != 0:
        side = "buy" if last["side"] > 0 else "sell"
        coid = "tiyaa-a-" + hashlib.sha1(f"{env}|{strategy}|{market}|{bar}".encode()).hexdigest()[:16]
        tgt = last.get("target")
        r = engine.place(env, market, side, float(last["stop"]), None if pd.isna(tgt) else float(tgt),
                         source=f"auto:{strategy}", coid=coid, note=f"signal on the {bar} bar")
        what = f"{side} {r['status']}" + (f": {r.get('msg')}" if r.get("msg") else "")
        if r["status"] == "placed":
            cfg["opened_bar"] = bar
    cfg["last_bar"] = bar
    return what


def _loop():
    while True:
        for env in ("demo", "live"):
            try:
                st = engine.settings(env)
            except Exception:
                continue
            if st.get("kill"):
                continue
            for k, cfg in list(st.get("auto", {}).items()):
                if not cfg.get("on"):
                    continue
                strategy, market = k.split("|", 1)
                try:
                    what = step(env, strategy, market, cfg)
                    if what:
                        engine._log({"env": env, "event": "auto_step", "strategy": strategy, "market": market,
                                     "bar": cfg.get("last_bar"), "what": what})
                except (DeltaError, Exception) as e:      # keep running; record the problem
                    engine._log({"env": env, "event": "auto_error", "strategy": strategy, "market": market,
                                 "msg": f"{e.__class__.__name__}: {e}"[:300]})
                with engine._lock:
                    s = engine._load()
                    a = engine._envs(s, env)["auto"]
                    if k in a:
                        a[k].update({x: cfg.get(x) for x in ("last_bar", "opened_bar")})
                        engine._save(s)
        time.sleep(POLL_S)


def start_background():
    global _started
    if not _started:
        _started = True
        threading.Thread(target=_loop, name="delta-auto", daemon=True).start()
