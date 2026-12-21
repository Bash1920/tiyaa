"""Run a strategy file in a separate process and check it, printing one JSON line.

    python checker.py <strategy.py> [timeframe]

Checks: it imports; it has signals(df, p) and PARAMS; on real BTC history it returns a
DataFrame with 'side' (-1/0/1) and 'stop' where side != 0; stops are on the right side
of the close; and it does not look ahead: signals for the same bars must not change
when the newest 400 bars are removed. Runs under a time limit set by the caller.
"""
import importlib.util
import json
import sys
from pathlib import Path

WEBUI = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WEBUI))


def main(path, tf):
    out = {"ok": False, "problems": [], "warnings": []}
    try:
        spec = importlib.util.spec_from_file_location("candidate", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    except Exception as e:
        out["problems"].append(f"the file does not load: {e.__class__.__name__}: {e}")
        return out
    if not callable(getattr(mod, "signals", None)):
        out["problems"].append("it needs a function signals(df, p)")
        return out
    params = getattr(mod, "PARAMS", None)
    if not isinstance(params, dict):
        out["problems"].append("it needs PARAMS = {...} (a dict, may be empty)")
        return out
    p = dict(params)
    p.setdefault("max_bars", 30)
    out["name"] = str(getattr(mod, "NAME", ""))[:80]
    out["timeframe"] = getattr(mod, "TIMEFRAME", tf)
    import numpy as np
    import pandas as pd
    from research import store
    df = store.load(f"BTCUSDT_{out['timeframe'] if out['timeframe'] in ('15m', '1h', '4h', '1d') else '1h'}")
    if df is None:
        out["problems"].append("no BTC history stored to check against")
        return out
    df = df.iloc[-3000:].copy()
    try:
        sig = mod.signals(df.copy(), dict(p))
    except Exception as e:
        out["problems"].append(f"signals() failed: {e.__class__.__name__}: {e}")
        return out
    if not isinstance(sig, pd.DataFrame) or "side" not in sig or "stop" not in sig:
        out["problems"].append("signals() must return a DataFrame with 'side' and 'stop' columns")
        return out
    sig = sig.reindex(df.index)
    side = sig["side"].fillna(0)
    if not side.isin([-1, 0, 1]).all():
        out["problems"].append("'side' must be 1 (buy), -1 (sell) or 0")
    act = side != 0
    out["signals"] = int(act.sum())
    out["longs"], out["shorts"] = int((side > 0).sum()), int((side < 0).sum())
    if act.any():
        st = sig.loc[act, "stop"]
        if st.isna().any():
            out["problems"].append(f"{int(st.isna().sum())} signal(s) have no stop price")
        wrong = ((df.loc[act, "close"] - st) * side[act] <= 0).sum()
        if wrong:
            out["problems"].append(f"{int(wrong)} signal(s) have the stop on the wrong side of the price")
    else:
        out["warnings"].append("no signals at all on the last 3000 bars of BTC")
    try:
        cut = df.iloc[:-400].copy()
        s2 = mod.signals(cut.copy(), dict(p)).reindex(cut.index)
        a = sig.loc[cut.index, ["side", "stop"]].fillna(0).to_numpy(float)
        b = s2[["side", "stop"]].fillna(0).to_numpy(float)
        diff = ~np.isclose(a, b, rtol=1e-9, atol=1e-9).all(axis=1)
        diff[:300] = False                       # indicator warm-up may differ at the very start
        if diff.any():
            out["problems"].append(f"it looks ahead: {int(diff.sum())} past signal(s) change when newer bars are "
                                   f"removed (e.g. .shift(-1), centered windows, or whole-history statistics)")
    except Exception as e:
        out["warnings"].append(f"look-ahead check could not run: {e.__class__.__name__}: {e}")
    out["ok"] = not out["problems"]
    return out


if __name__ == "__main__":
    res = main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "1h")
    print(json.dumps(res))
