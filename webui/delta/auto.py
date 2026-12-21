"""Following a strategy on Delta: it runs a Strategy Lab strategy on Delta's own candles, on
the strategy's timeframe, once per completed bar, in one of two modes:

  auto   sends its entries and exits through the engine (same limits, stop on Delta, kill switch)
  alert  sends nothing: a Mac notification and a pre-filled ticket wait on the Delta page for you
         to place or dismiss (it expires when the next bar closes)

Gate for auto: the strategy must pass a long-history test, either Tiyaa's research test
(research/data/results.json) or the six-market test (builder/markets.py) on that market and
at least one other history. On demo, a strategy that has not passed may also run as a
"trial" (auto with fake money), labelled as such everywhere. Live is locked in the engine.
Parameters: the variant the research test picked, else the strategy's own defaults.
"""
import hashlib
import importlib
import threading
import time
import uuid
from datetime import datetime, timezone

import pandas as pd

from . import engine
from .client import Client

TF_S = {"15m": 900, "1h": 3600, "4h": 14400, "1d": 86400}
FETCH_BARS = {"15m": 6000, "1h": 1800, "4h": 1500, "1d": 1000}
POLL_S = 30
MAX_SIGNALS = 50
_started = False


# ---------------------------------------------------------------- gates
def _research(strategy: str):
    try:
        from research import tests
        res = tests.results() or {}
    except Exception:
        return None, None
    found = []
    for i in res.get("ideas", []):
        picked = (i.get("picked") or {}).get("strategy")
        if picked == strategy:
            found.append((i.get("verdict"), f"{tests.VERDICT_TEXT.get(i.get('verdict'), i.get('verdict'))} "
                                            f"({i.get('name')})"))
        elif any(v.get("strategy") == strategy for v in i.get("variants", [])):
            found.append(("fails", f"tested, not picked ({i.get('name')})"))
    if not found:
        return None, None
    best = next((f for f in found if f[0] == "passes"), found[0])
    return best[0], "; ".join(t for _, t in found)


def _verdict(strategy: str, market: str | None = None):
    """('passes' | other | None, text) for this strategy, on this market if given."""
    v, text = _research(strategy)
    if v == "passes":
        return v, text
    try:
        from builder import markets
        r = markets.get(strategy)
    except Exception:
        r = None
    if r and "markets" in r:
        if market:
            ok, why = markets.eligible(strategy, market)
            return ("passes" if ok else "fails"), why
        on = r.get("passes_on") or []
        return ("passes" if r.get("overall") == "passes" else "fails"), \
            (f"six-market test: passes on {', '.join(on)}" if on else "six-market test: passes on no market")
    return v, text or "not tested yet: test it on the six markets in the Strategy Builder"


def candidates() -> list:
    """Strategies that could be followed, with their verdicts (overall and per market)."""
    out = []
    from lab import registry
    for s in registry.list_strategies():
        if s.get("error"):
            continue
        v, text = _verdict(s["key"])
        per = {m: _verdict(s["key"], m)[0] == "passes" for m in engine.MARKETS}
        out.append({"key": s["key"], "name": s.get("name", s["key"]), "verdict": v, "verdict_text": text,
                    "eligible": any(per.values()), "eligible_markets": [m for m, ok in per.items() if ok]})
    return out


def _module(strategy: str):
    return importlib.import_module(f"lab.strategies.{strategy}")


def params_for(strategy: str) -> dict:
    """The variant the research test picked for this strategy, on top of its defaults."""
    p = dict(getattr(_module(strategy), "PARAMS", {}))
    try:
        from research import tests
        for i in (tests.results() or {}).get("ideas", []):
            pk = i.get("picked") or {}
            if pk.get("strategy") == strategy:
                p.update(pk.get("params") or {})
                break
    except Exception:
        pass
    return p


def set_auto(env: str, strategy: str, market: str, on: bool, trial: bool = False, mode: str = "auto") -> dict:
    market = market.strip().upper()
    mode = mode if mode in ("auto", "alert") else "auto"
    v, tf = None, "1h"
    if on:
        if market not in engine.MARKETS:
            raise ValueError(f"{market} is not one of the six markets.")
        if env == "live" and engine.LIVE_LOCKED:
            raise ValueError("Live trading is locked.")
        v, text = _verdict(strategy, market)
        if mode == "auto" and v != "passes" and not (trial and env == "demo"):
            raise ValueError(f"{strategy} cannot run automatically on {market}: {text}. Only a strategy that "
                             f"passes the long-history test can be switched on (or run as a demo trial).")
        tf = getattr(_module(strategy), "TIMEFRAME", "1h")
        if tf not in TF_S:
            raise ValueError(f"{strategy} uses timeframe {tf}; Delta following supports 15m, 1h, 4h and 1d.")
    with engine._lock:
        s = engine._load()
        a = engine._envs(s, env)["auto"]
        k = f"{strategy}|{market}"
        if on:
            a[k] = {"on": True, "since": datetime.now(timezone.utc).isoformat(timespec="seconds"), "last_bar": None,
                    "mode": mode, "trial": mode == "auto" and v != "passes", "params": params_for(strategy),
                    "timeframe": tf}
        else:
            a.pop(k, None)
        engine._save(s)
    engine._log({"env": env, "event": "auto", "strategy": strategy, "market": market, "on": bool(on), "mode": mode,
                 "trial": bool(on) and mode == "auto" and v != "passes"})
    return engine.settings(env)["auto"]


# ---------------------------------------------------------------- candles
def _candles(c: Client, sym: str, tf: str = "1h", bars: int | None = None) -> pd.DataFrame:
    step = TF_S[tf]
    bars = bars or FETCH_BARS[tf]
    end = int(time.time())
    rows, stop = [], end
    while bars > 0:                       # Delta returns up to 4000 candles a request
        n = min(bars, 4000)
        r = c.get("/v2/history/candles", {"resolution": tf, "symbol": sym, "start": stop - n * step, "end": stop},
                  auth=False)["result"]
        if not r:
            break
        rows += r
        stop -= n * step
        bars -= n
    df = pd.DataFrame(rows).drop_duplicates("time")
    df.index = pd.to_datetime(df["time"], unit="s", utc=True)
    df = df.sort_index()[["open", "high", "low", "close", "volume"]].astype(float)
    return df[df.index + pd.Timedelta(seconds=step) <= pd.Timestamp.now(tz="UTC")]     # completed bars only


def _latest_done(tf: str) -> str:
    step = TF_S[tf]
    t = (int(time.time()) // step) * step - step
    return pd.Timestamp(t, unit="s", tz="UTC").isoformat()


# ---------------------------------------------------------------- alert-mode signals
def _notify(title, text):
    try:
        from pricealerts.watcher import notify
        threading.Thread(target=notify, args=(title, text), daemon=True).start()
    except Exception:
        pass


def signals(env: str) -> list:
    now = time.time()
    with engine._lock:
        e = engine._envs(engine._load(), env)
        return [x for x in e.get("signals", []) if x["expires"] > now and x.get("state") == "waiting"]


def _add_signal(env, sig):
    with engine._lock:
        s = engine._load()
        e = engine._envs(s, env)
        e["signals"] = ([sig] + e.get("signals", []))[:MAX_SIGNALS]
        engine._save(s)


def take_signal(env: str, sid: str, place: bool, risk_usd=None) -> dict:
    with engine._lock:
        s = engine._load()
        e = engine._envs(s, env)
        sig = next((x for x in e.get("signals", []) if x["id"] == sid), None)
        if not sig or sig.get("state") != "waiting":
            raise ValueError("that signal is no longer waiting")
        if sig["expires"] <= time.time():
            raise ValueError("that signal has expired: its bar is no longer the latest")
        sig["state"] = "placing" if place else "dismissed"
        engine._save(s)
    if not place:
        engine._log({"env": env, "event": "signal", "action": "dismissed", "strategy": sig["strategy"],
                     "market": sig["market"], "side": sig["side"]})
        return {"status": "dismissed"}
    r = engine.place(env, sig["market"], sig["side"], sig["stop"], sig.get("target"), risk_usd=risk_usd,
                     source=f"alert:{sig['strategy']}", coid=sig["coid"], note=f"alert from the {sig['bar']} bar")
    with engine._lock:
        s = engine._load()
        for x in engine._envs(s, env).get("signals", []):
            if x["id"] == sid:
                x["state"] = r["status"]
        engine._save(s)
    return r


# ---------------------------------------------------------------- one bar
def step(env: str, strategy: str, market: str, cfg: dict) -> str | None:
    """Act on the latest completed bar once. Returns what happened, or None if nothing new."""
    tf = cfg.get("timeframe") or "1h"
    if cfg.get("last_bar") == _latest_done(tf):
        return None                                   # nothing new yet: no request sent
    c = Client(env)
    mod = _module(strategy)
    df = _candles(c, market, tf)
    if len(df) < getattr(mod, "MIN_BARS", 300):
        return f"not enough candles ({len(df)})"
    bar = df.index[-1].isoformat()
    if cfg.get("last_bar") == bar:
        return None
    p = dict(getattr(mod, "PARAMS", {}), **(cfg.get("params") or {}))
    p.setdefault("max_bars", 30)
    sig = mod.signals(df.copy(), p).reindex(df.index)
    last = sig.iloc[-1]
    acct = engine.account(env)
    pos = next((x for x in acct["positions"] if x["symbol"] == market), None)
    raw_side = last.get("side", 0)
    side_now = 0 if pd.isna(raw_side) else int(raw_side)
    raw_exit = last.get("exit", False)
    want_exit = False if pd.isna(raw_exit) else bool(raw_exit)
    what = "no signal"
    if cfg.get("mode") == "alert":
        if side_now and not pos:
            side = "buy" if side_now > 0 else "sell"
            tgt = last.get("target")
            tgt = None if tgt is None or pd.isna(tgt) else float(tgt)
            _add_signal(env, {"id": uuid.uuid4().hex[:10], "at": time.time(), "strategy": strategy, "market": market,
                              "side": side, "stop": float(last["stop"]), "target": tgt, "bar": bar,
                              "ref_price": float(df["close"].iloc[-1]), "state": "waiting",
                              "expires": pd.Timestamp(bar).timestamp() + 2 * TF_S[tf],
                              "coid": "tiyaa-s-" + hashlib.sha1(f"{env}|{strategy}|{market}|{bar}".encode()).hexdigest()[:16]})
            _notify(f"Tiyaa · {strategy}: {side.upper()} {market}",
                    f"stop {float(last['stop']):g}" + (f", target {tgt:g}" if tgt else "")
                    + ". Place or dismiss it on the Delta page.")
            what = f"alert: {side}"
        elif pos and want_exit:
            _notify(f"Tiyaa · {strategy}: exit {market}", "The strategy says get out. Close it on the Delta page.")
            what = "alert: exit"
        cfg["last_bar"] = bar
        return what
    if not pos:
        cfg["opened_bar"] = None               # its stop or target closed it on Delta (or someone else did)
    opened = cfg.get("opened_bar")             # set only for a position this strategy opened
    held = (df.index[-1] - pd.Timestamp(opened)).total_seconds() / TF_S[tf] if opened else 0
    if pos and opened and (want_exit or held >= p.get("max_bars", 10 ** 9)):
        r = engine.close(env, market, reason=f"auto:{strategy}")
        what = f"closed ({r['status']})"
        cfg["opened_bar"] = None
    elif not pos and side_now:
        side = "buy" if side_now > 0 else "sell"
        coid = "tiyaa-a-" + hashlib.sha1(f"{env}|{strategy}|{market}|{bar}".encode()).hexdigest()[:16]
        tgt = last.get("target")
        r = engine.place(env, market, side, float(last["stop"]), None if tgt is None or pd.isna(tgt) else float(tgt),
                         source=f"auto:{strategy}" + (" (trial)" if cfg.get("trial") else ""), coid=coid,
                         note=f"signal on the {bar} bar")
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
                                     "bar": cfg.get("last_bar"), "what": what, "mode": cfg.get("mode", "auto")})
                except Exception as e:      # keep running; record the problem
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
