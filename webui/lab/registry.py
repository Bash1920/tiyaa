"""Find strategy files, run them, and log every run.

Strategy files are re-imported on every request, so a new or edited file in
lab/strategies/ shows up without restarting the app.
"""
import importlib
import json
import time
import traceback
from pathlib import Path

import pandas as pd

from . import backtest, data, summary

HERE = Path(__file__).resolve().parent
STRAT_DIR = HERE / "strategies"
RUNS = HERE / "runs.jsonl"   # local log of every run (git-ignored)


def _load(key: str):
    if not key.replace("_", "").isalnum() or key.startswith("_"):
        raise ValueError("bad strategy name")
    path = STRAT_DIR / f"{key}.py"
    if not path.exists():
        raise ValueError(f"no strategy file {key}.py")
    mod = importlib.import_module(f"lab.strategies.{key}")
    return importlib.reload(mod)


def list_strategies() -> list:
    out = []
    for f in sorted(STRAT_DIR.glob("*.py")):
        if f.name.startswith("_"):
            continue
        key = f.stem
        try:
            m = _load(key)
            out.append({"key": key, "name": getattr(m, "NAME", key), "description": getattr(m, "DESCRIPTION", ""),
                        "markets": getattr(m, "MARKETS", ""), "params": getattr(m, "PARAMS", {}),
                        "engine": key.startswith("engine_"), "file": str(f)})
        except Exception as e:
            out.append({"key": key, "name": key, "error": f"{e.__class__.__name__}: {e}", "params": {}, "file": str(f)})
    return out


def _params(defaults: dict, given: dict) -> dict:
    p = dict(defaults)
    for k, v in (given or {}).items():
        if k in defaults and v not in (None, ""):
            p[k] = type(defaults[k])(float(v)) if isinstance(defaults[k], (int, float)) else v
    p.setdefault("max_bars", 30)
    return p


def run(key: str, symbol: str, timeframe: str, bars: int = 3000, params: dict | None = None,
        fee: float | None = None, log: bool = True) -> dict:
    t0 = time.time()
    m = _load(key)
    p = _params(getattr(m, "PARAMS", {}), params)
    df, info = data.load(symbol, timeframe, bars)
    info["market"] = data.market(symbol)
    if fee is None:
        fee = data.DEFAULT_FEE[info["market"]]
    try:
        sig = m.signals(df.copy(), p)
    except Exception as e:
        raise ValueError(f"strategy error: {e.__class__.__name__}: {e}\n{traceback.format_exc(limit=3)}")
    if not isinstance(sig, pd.DataFrame) or "side" not in sig or "stop" not in sig:
        raise ValueError("signals() must return a DataFrame with at least 'side' and 'stop' columns")
    sig = sig.reindex(df.index)
    res = backtest.backtest(df, sig, int(p["max_bars"]), float(fee), info["market"], timeframe)
    res.update({"strategy": {"key": key, "name": getattr(m, "NAME", key)}, "params": p, "fee": fee,
                "data": info, "seconds": round(time.time() - t0, 2)})
    res["summary"]["progress"] = summary.progress(_previous(key, info["symbol"], timeframe), res)
    if log:
        _log(res)
    return res


def _previous(key: str, symbol: str, timeframe: str):
    """The last logged run of this strategy on this instrument and timeframe."""
    if not RUNS.exists():
        return None
    for line in reversed(RUNS.read_text().splitlines()):
        try:
            x = json.loads(line)
        except ValueError:
            continue
        if x.get("strategy") == key and x.get("symbol") == symbol and x.get("timeframe") == timeframe:
            return x
    return None


def _log(res: dict):
    a, r = res["all"], res["recent"]
    line = {
        "at": int(time.time() * 1000), "strategy": res["strategy"]["key"], "name": res["strategy"]["name"],
        "symbol": res["data"]["symbol"], "timeframe": res["data"]["timeframe"], "bars": res["data"]["bars"],
        "source": res["data"]["source"], "params": res["params"], "fee": res["fee"],
        "n": a.get("n", 0), "avg_net": a.get("avg_net"), "win_pct": a.get("win_pct"),
        "recent_avg_net": r.get("avg_net"), "p_random_beats": res["p_random_beats"],
        "verdict": res["verdict"]["code"],
    }
    with RUNS.open("a") as f:
        f.write(json.dumps(line) + "\n")


def runs(limit: int = 300) -> dict:
    if not RUNS.exists():
        return {"total": 0, "runs": []}
    lines = RUNS.read_text().splitlines()
    rows = [json.loads(x) for x in lines if x.strip()]
    return {"total": len(rows), "runs": rows[-limit:][::-1]}
