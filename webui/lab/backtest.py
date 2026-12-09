"""Backtester for Strategy Lab strategies.

A strategy returns, for every bar, what it would do at that bar's CLOSE:
    side    1 = go long, -1 = go short, 0 = nothing
    stop    stop-loss price (required with a side)
    target  take-profit price, or NaN for none
    exit    optional: True on a bar whose close says "get out" (exit next open)
    trail   optional: trailing-stop distance in price, applied after each close

Rules (same as ml/measure.py, which produced Tiyaa's measured numbers):
    - entry at the NEXT bar's open; one position at a time
    - stop and target are checked on every bar's high/low; a bar that touches
      both counts as the stop (the loss)
    - a gap through the stop exits at that bar's open, not at the stop
    - otherwise the trade closes on an exit signal (next open) or after
      max_bars at the close
    - fee: round trip as a fraction of price (0.10% by default), in R as
      fee x entry / risk. Gross R is shown only to show what the fee ate.

Honesty checks on every run:
    - first 70% vs last 30% of the history, side by side
    - a coin-flip baseline: the same entry bars, stop and target distances and
      holding times, with a random direction, 300 times. If the strategy does
      not beat most of those, its "edge" is the exit geometry, not the signal.
"""
import math

import numpy as np
import pandas as pd

from . import summary as summary_mod

SPLIT = 0.70
BASELINE_RUNS = 300


def _f(x):
    return None if x is None or (isinstance(x, float) and not math.isfinite(x)) else float(x)


def simulate(df: pd.DataFrame, sig: pd.DataFrame, max_bars: int, fee: float) -> list:
    o, h, l, c = (df[k].to_numpy(float) for k in ("open", "high", "low", "close"))
    n = len(df)
    side = sig["side"].fillna(0).to_numpy(float)
    stop = sig["stop"].to_numpy(float)
    target = sig["target"].to_numpy(float) if "target" in sig else np.full(n, np.nan)
    exit_ = sig["exit"].fillna(False).to_numpy(bool) if "exit" in sig else np.zeros(n, bool)
    trail = sig["trail"].to_numpy(float) if "trail" in sig else np.full(n, np.nan)
    times = df.index

    trades = []
    i = 0
    while i < n - 1:
        s = side[i]
        if s == 0 or not math.isfinite(stop[i]):
            i += 1
            continue
        s = 1 if s > 0 else -1
        e = i + 1
        entry = o[e]
        risk = (entry - stop[i]) * s
        if not risk > 0:            # opened beyond the stop: no trade
            i += 1
            continue
        tgt = target[i] if math.isfinite(target[i]) and (target[i] - entry) * s > 0 else np.nan
        cur = stop[i]
        out, px, x = "time", None, None
        last = min(e + max_bars, n) - 1
        for j in range(e, last + 1):
            if (s > 0 and l[j] <= cur) or (s < 0 and h[j] >= cur):
                gap = (s > 0 and o[j] < cur) or (s < 0 and o[j] > cur)
                px, x = (o[j] if gap else cur), j
                out = "trail" if cur != stop[i] else "stop"
                break
            if math.isfinite(tgt) and ((s > 0 and h[j] >= tgt) or (s < 0 and l[j] <= tgt)):
                px, x, out = tgt, j, "target"
                break
            if exit_[j] and j + 1 < n and j < last:
                px, x, out = o[j + 1], j + 1, "exit"
                break
            if math.isfinite(trail[j]):
                nv = c[j] - s * trail[j]
                cur = max(cur, nv) if s > 0 else min(cur, nv)
        if px is None:
            px, x = c[last], last
        r_gross = (px - entry) * s / risk
        r_net = r_gross - fee * entry / risk
        trades.append({
            "i": e, "x": x, "side": "LONG" if s > 0 else "SHORT",
            "entry_time": int(times[e].timestamp() * 1000), "exit_time": int(times[x].timestamp() * 1000),
            "entry": float(entry), "stop": float(stop[i]), "target": _f(tgt), "exit": float(px),
            "outcome": out, "bars": int(x - e + 1), "risk_pct": float(risk / entry * 100),
            "r_gross": float(r_gross), "r_net": float(r_net),
        })
        i = x if x > i else i + 1
    return trades


def metrics(trades: list) -> dict:
    if not trades:
        return {"n": 0}
    r = np.array([t["r_net"] for t in trades])
    g = np.array([t["r_gross"] for t in trades])
    eq = np.cumsum(r)
    dd = float(np.max(np.maximum.accumulate(np.concatenate([[0], eq])) - np.concatenate([[0], eq])))
    streak = worst = 0
    for v in r:
        streak = streak + 1 if v <= 0 else 0
        worst = max(worst, streak)
    wins, losses = r[r > 0].sum(), -r[r <= 0].sum()
    rng = np.random.default_rng(7)
    boots = rng.choice(r, size=(2000, len(r)), replace=True).mean(axis=1) if len(r) > 1 else r
    return {
        "n": int(len(r)),
        "win_pct": float((r > 0).mean() * 100),
        "avg_gross": float(g.mean()),
        "avg_net": float(r.mean()),
        "fee_r": float((g - r).mean()),
        "total_net": float(r.sum()),
        "profit_factor": float(wins / losses) if losses > 0 else None,
        "max_dd": dd,
        "worst_streak": int(worst),
        "avg_bars": float(np.mean([t["bars"] for t in trades])),
        "ci_low": float(np.percentile(boots, 2.5)),
        "ci_high": float(np.percentile(boots, 97.5)),
    }


def baseline(df: pd.DataFrame, trades: list, fee: float, runs: int = BASELINE_RUNS) -> dict | None:
    """Coin flip with the strategy's own timing and geometry."""
    if len(trades) < 5:
        return None
    h, l, c = (df[k].to_numpy(float) for k in ("high", "low", "close"))
    rng = np.random.default_rng(11)
    out = np.empty(runs)
    for k in range(runs):
        tot = 0.0
        for t in trades:
            s = 1 if rng.random() < 0.5 else -1
            entry, risk = t["entry"], abs(t["entry"] - t["stop"])
            stop = entry - s * risk
            tgt = entry + s * abs(t["target"] - entry) if t["target"] is not None else None
            last = t["i"] + t["bars"] - 1
            px = None
            for j in range(t["i"], last + 1):
                if (s > 0 and l[j] <= stop) or (s < 0 and h[j] >= stop):
                    px = stop
                    break
                if tgt is not None and ((s > 0 and h[j] >= tgt) or (s < 0 and l[j] <= tgt)):
                    px = tgt
                    break
            if px is None:
                px = c[last]
            tot += (px - entry) * s / risk - fee * entry / risk
        out[k] = tot / len(trades)
    return {"runs": runs, "mean": float(out.mean()), "p95": float(np.percentile(out, 95)), "dist": out}


def verdict(all_m: dict, oos: dict, base: dict | None, p_beat: float | None) -> tuple:
    if all_m.get("n", 0) < 30:
        return "few", f"Too few trades ({all_m.get('n', 0)}) to judge. Test more history or another timeframe."
    if all_m["avg_net"] <= 0:
        return "loses", "Loses money after costs on this history."
    if oos.get("n", 0) < 10 or oos["avg_net"] <= 0:
        return "fragile", "Positive overall, but not on the most recent 30% of the history. Likely fitted to the past."
    if p_beat is not None and p_beat > 0.05:
        return "coinflip", "Positive, but a coin flip with the same entries and exits does about as well: the edge is the exit geometry, not the signal."
    if all_m["ci_low"] <= 0:
        return "unsure", "Positive and beats the coin flip, but the range of likely results still includes zero. Needs more trades."
    return "promising", "Positive after costs, holds on the recent 30%, and beats the coin flip. Still one test: check other instruments before trusting it."


def backtest(df: pd.DataFrame, sig: pd.DataFrame, max_bars: int, fee: float = 0.001,
             market: str = "other", timeframe: str | None = None) -> dict:
    trades = simulate(df, sig, max_bars, fee)
    cut = int(len(df) * SPLIT)
    first = [t for t in trades if t["i"] < cut]
    recent = [t for t in trades if t["i"] >= cut]
    m_all, m_first, m_recent = metrics(trades), metrics(first), metrics(recent)
    base = baseline(df, trades, fee)
    p_beat = None
    if base is not None:
        p_beat = float((base["dist"] >= m_all["avg_net"]).mean())
        base = {k: v for k, v in base.items() if k != "dist"}
    code, text = verdict(m_all, m_recent, base, p_beat)
    try:
        summ = summary_mod.build(df, trades, m_all, m_first, m_recent, p_beat, code, fee, market, timeframe)
    except Exception as e:   # a summary bug must not lose the test itself
        summ = {"headline": f"Summary unavailable ({e.__class__.__name__}: {e})", "stand": [], "findings": [],
                "next_steps": [], "stats": {}}

    # What the strategy says on the latest completed bar.
    last = sig.iloc[-1]
    now = None
    if last.get("side", 0) not in (0, None) and not pd.isna(last.get("side")) and math.isfinite(float(last.get("stop", np.nan))):
        s = int(np.sign(last["side"]))
        now = {"side": "LONG" if s > 0 else "SHORT", "ref_close": float(df["close"].iloc[-1]),
               "stop": float(last["stop"]),
               "target": _f(float(last["target"])) if "target" in sig and (float(last["target"]) - float(df["close"].iloc[-1])) * s > 0 else None,
               "bar_time": int(df.index[-1].timestamp() * 1000)}

    eq, run = [], 0.0
    for t in trades:
        run += t["r_net"]
        eq.append([t["exit_time"], round(run, 4)])
    return {
        "all": m_all, "first": m_first, "recent": m_recent,
        "split_time": int(df.index[cut].timestamp() * 1000) if cut < len(df) else None,
        "baseline": base, "p_random_beats": p_beat,
        "verdict": {"code": code, "text": text},
        "summary": summ,
        "now": now, "equity": eq,
        "trades": [{k: v for k, v in t.items() if k not in ("i", "x")} for t in trades][-300:],
    }
