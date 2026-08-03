"""Backtest a declarative rule set — the engine behind the strategy builder.

Reads a JSON spec on stdin, writes a JSON result on stdout. Same contract as
analyze_chart.py so the Node side treats them alike.

DESIGN RULES, each one earned the hard way in this project:

  1. NET OF COST, ALWAYS. Fees are a fixed % of price; 1R is an ATR multiple.
     cost_in_R = round_trip_pct / ATR%. On BTC 1h that is 0.24R per trade, which
     is larger than any edge measured here. A gross number is not tradeable and
     is not reported alone.

  2. WALK-FORWARD BY DEFAULT. An in-sample result is a hypothesis. Six candidate
     improvements looked good in-sample this week and died out-of-sample.

  3. CLOSED BARS ONLY. The forming candle repaints every indicator.

  4. NO GREENLIGHT WITHOUT THE GATE. A strategy passes only if it clears
     pre-registered criteria — enough samples, CI lower bound above zero net of
     cost, and out-of-sample agreement. Anything else reports as inconclusive,
     never as success.
"""
import sys, json, math
import pandas as pd

import indicators
import patterns as pat
from analyze_chart import build_dataframe

# Pre-registered gate. Deliberately hard to pass.
GATE = {
    "min_trades": 200,
    "min_oos_trades": 60,
    "require_ci_above_zero": True,
    "require_oos_positive": True,
}

OPS = {
    "<":  lambda a, b: a < b,
    "<=": lambda a, b: a <= b,
    ">":  lambda a, b: a > b,
    ">=": lambda a, b: a >= b,
}

# Fields a rule may reference. Kept explicit so a typo fails loudly rather than
# silently evaluating to False and producing a strategy that never trades.
FIELDS = {
    "rsi": lambda r, d, i: r.get("rsi"),
    "macd_hist": lambda r, d, i: (r.get("macd") - r.get("macd_signal"))
        if r.get("macd") is not None and r.get("macd_signal") is not None else None,
    "sma20_vs_sma50_pct": lambda r, d, i: (100 * (r["sma_20"] - r["sma_50"]) / r["sma_50"])
        if r.get("sma_20") is not None and r.get("sma_50") else None,
    "price_vs_sma20_pct": lambda r, d, i: (100 * (r["close"] - r["sma_20"]) / r["sma_20"])
        if r.get("sma_20") else None,
    "atr_pct": lambda r, d, i: (100 * r["atr"] / r["close"]) if r.get("atr") else None,
    "bb_pos": lambda r, d, i: ((r["close"] - r["bb_lower"]) / (r["bb_upper"] - r["bb_lower"]))
        if r.get("bb_upper") is not None and r.get("bb_lower") is not None
        and r["bb_upper"] != r["bb_lower"] else None,
    "roc_24": lambda r, d, i: (100 * (d["close"].iloc[i] - d["close"].iloc[i - 24]) / d["close"].iloc[i - 24])
        if i >= 24 else None,
    "roc_72": lambda r, d, i: (100 * (d["close"].iloc[i] - d["close"].iloc[i - 72]) / d["close"].iloc[i - 72])
        if i >= 72 else None,
}


def evaluate(conditions, row, df, i):
    """All conditions must hold. A missing value fails — never passes silently."""
    for c in conditions:
        fn = FIELDS.get(c.get("field"))
        if fn is None:
            raise ValueError(f"unknown field: {c.get('field')}")
        op = OPS.get(c.get("op"))
        if op is None:
            raise ValueError(f"unknown operator: {c.get('op')}")
        v = fn(row, df, i)
        if v is None or not op(v, float(c.get("value"))):
            return False
    return True


def simulate(future, side, entry, atr, stop_m, target_m, max_bars):
    """Bar-by-bar. If both levels sit inside one bar, assume the STOP filled —
    the pessimistic read. Assuming the target would inflate every result."""
    tgt = entry + target_m * atr if side == "BUY" else entry - target_m * atr
    stop = entry - stop_m * atr if side == "BUY" else entry + stop_m * atr
    rr = target_m / stop_m
    for c in future[:max_bars]:
        if side == "BUY":
            if c["low"] <= stop: return -1.0
            if c["high"] >= tgt: return rr
        else:
            if c["high"] >= stop: return -1.0
            if c["low"] <= tgt: return rr
    return 0.0


def median(xs):
    s = sorted(xs)
    n = len(s)
    if not n:
        return None
    return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2


def stats(pairs):
    """pairs = [(gross_R, cost_R), ...]

    Each trade is netted against ITS OWN cost before any averaging. Subtracting
    a single average cost from the mean is wrong: cost is 0.10% / ATR%, so it
    varies bar to bar, and on a thin instrument it explodes. PAXG 4h bars reach
    an ATR of 0.005% of price, which is a cost of 19.99R on that one trade — a
    mean built from those is meaningless, and it silently poisons every other
    symbol in the same run.

    Cost is therefore reported as a MEDIAN (robust to those spikes) while the
    expectancy is computed from per-trade nets.
    """
    n = len(pairs)
    if n == 0:
        return None
    nets = [g - c for g, c in pairs]
    costs = [c for _, c in pairs]
    mu = sum(nets) / n
    base = {
        "trades": n,
        "win_pct": round(100 * sum(1 for g, _ in pairs if g > 0) / n, 1),
        "gross_R": round(sum(g for g, _ in pairs) / n, 4),
        "net_R": round(mu, 4),
        "median_cost_R": round(median(costs), 4),
        # Trades where fees exceed half the risk budget. Not excluded — hiding
        # them would flatter the result — but counted, because a strategy that
        # only works on bars this thin is not tradeable in practice.
        "untradeable_pct": round(100 * sum(1 for c in costs if c > 0.5) / n, 1),
    }
    if n < 2:
        return {**base, "ci_low": None, "ci_high": None}
    sd = math.sqrt(sum((x - mu) ** 2 for x in nets) / (n - 1))
    se = sd / math.sqrt(n)
    return {**base, "ci_low": round(mu - 1.96 * se, 4), "ci_high": round(mu + 1.96 * se, 4)}


def run(spec, series):
    entry_rules = spec.get("entry") or []
    side = (spec.get("side") or "BUY").upper()
    if side not in ("BUY", "SELL"):
        raise ValueError("side must be BUY or SELL")
    ex = spec.get("exits") or {}
    stop_m = float(ex.get("stop_atr", 1.0))
    target_m = float(ex.get("target_atr", 2.0))
    max_bars = int(ex.get("max_bars", 8))
    if stop_m <= 0 or target_m <= 0:
        raise ValueError("stop_atr and target_atr must be > 0")
    round_trip = float((spec.get("costs") or {}).get("round_trip_pct", 0.10))

    trades = []          # (position 0..1, R, cost_in_R, symbol)
    per_symbol = {}

    for symbol, candles in series.items():
        if len(candles) < 120:
            continue
        df = indicators.add_all(build_dataframe(candles))
        n = len(df)
        sym_trades = []
        for i in range(80, n - 1):
            row = df.iloc[i]
            r = {k: (None if pd.isna(row.get(k)) else float(row.get(k)))
                 for k in ("close", "rsi", "macd", "macd_signal", "sma_20", "sma_50",
                           "bb_upper", "bb_lower", "atr") if k in row}
            atr = r.get("atr")
            if not atr or atr <= 0:
                continue
            if not evaluate(entry_rules, r, df, i):
                continue
            entry = r["close"]
            R = simulate(candles[i + 1:], side, entry, atr, stop_m, target_m, max_bars)
            cost_R = round_trip / (100 * atr / entry)     # fixed % fee expressed in R
            rec = (i / n, R, cost_R, symbol)
            trades.append(rec)
            sym_trades.append(rec)
        if sym_trades:
            per_symbol[symbol] = stats([(t[1], t[2]) for t in sym_trades])

    if not trades:
        return {"ok": True, "verdict": "no-trades", "trades": 0,
                "reason": "The rules never triggered on this data. Loosen a condition or widen the symbol list."}

    split = float(spec.get("split", 0.60))
    overall = stats([(t[1], t[2]) for t in trades])
    IS = stats([(t[1], t[2]) for t in trades if t[0] < split])
    OOS = stats([(t[1], t[2]) for t in trades if t[0] >= split])

    # --- the gate ---------------------------------------------------------
    reasons = []
    if overall["trades"] < GATE["min_trades"]:
        reasons.append(f"only {overall['trades']} trades, gate needs {GATE['min_trades']}")
    if not OOS or OOS["trades"] < GATE["min_oos_trades"]:
        reasons.append(f"out-of-sample sample too small (needs {GATE['min_oos_trades']})")
    if overall.get("ci_low") is None or overall["ci_low"] <= 0:
        reasons.append("net expectancy confidence interval does not clear zero")
    if OOS and OOS["net_R"] <= 0:
        reasons.append("out-of-sample net expectancy is not positive")
    if overall["untradeable_pct"] > 30:
        reasons.append(
            f"{overall['untradeable_pct']}% of trades sit on bars so thin that fees "
            "exceed half the risk budget — not tradeable in practice")

    verdict = "passes-gate" if not reasons else (
        "losing" if overall["net_R"] < 0 else "inconclusive")

    return {
        "ok": True,
        "verdict": verdict,
        "gate_failures": reasons,
        "median_cost_R": overall["median_cost_R"],
        "overall": overall,
        "in_sample": IS,
        "out_of_sample": OOS,
        "per_symbol": per_symbol,
        "note": ("Net expectancy is what you keep after fees. A gross figure is not "
                 "tradeable. Passing this gate means the rules were not disproved on "
                 "this data — it is not a prediction and not advice."),
    }


def evaluate_now(spec, series):
    """Does this strategy fire on the LATEST CLOSED bar?

    The backtest answers "did these rules ever work". This answers "do they hold
    right now" — the same rules, the same fields, the same code path, so a live
    signal can never quietly diverge from the thing that was tested.

    The bar is the last CLOSED one. Evaluating the forming bar would let a
    condition flicker on and off within the hour.
    """
    out = []
    for symbol, candles in series.items():
        if len(candles) < 120:
            out.append({"symbol": symbol, "fires": False, "reason": "not enough history"})
            continue
        df = indicators.add_all(build_dataframe(candles))
        i = len(df) - 1
        row = df.iloc[i]
        r = {k: (None if pd.isna(row.get(k)) else float(row.get(k)))
             for k in ("close", "rsi", "macd", "macd_signal", "sma_20", "sma_50",
                       "bb_upper", "bb_lower", "atr") if k in row}
        atr = r.get("atr")
        if not atr or atr <= 0:
            out.append({"symbol": symbol, "fires": False, "reason": "ATR unavailable"})
            continue

        # Report EVERY condition, not just the verdict. A strategy that does not
        # fire is more useful when you can see which clause missed and by how far.
        detail = []
        fires = True
        for c in (spec.get("entry") or []):
            fn = FIELDS.get(c.get("field"))
            v = fn(r, df, i) if fn else None
            ok = v is not None and OPS[c["op"]](v, float(c["value"]))
            fires = fires and ok
            detail.append({"field": c["field"], "op": c["op"], "target": c["value"],
                           "actual": None if v is None else round(v, 4), "pass": bool(ok)})

        side = (spec.get("side") or "BUY").upper()
        ex = spec.get("exits") or {}
        stop_m = float(ex.get("stop_atr", 1.0)); target_m = float(ex.get("target_atr", 2.0))
        entry = r["close"]
        round_trip = float((spec.get("costs") or {}).get("round_trip_pct", 0.10))
        cost_R = round_trip / (100 * atr / entry)

        out.append({
            "symbol": symbol,
            "fires": fires,
            "side": side,
            "bar_time": int(candles[-1]["time"]),
            "conditions": detail,
            "entry": round(entry, 6),
            "stop": round(entry - stop_m * atr if side == "BUY" else entry + stop_m * atr, 6),
            "target": round(entry + target_m * atr if side == "BUY" else entry - target_m * atr, 6),
            "risk_reward": round(target_m / stop_m, 3),
            "atr": round(atr, 6),
            "cost_R": round(cost_R, 4),
            # The trade has to clear its own cost before it is worth taking, so
            # the number travels WITH the signal rather than living in a report.
            "net_R_if_target": round(target_m / stop_m - cost_R, 4),
            "net_R_if_stopped": round(-1.0 - cost_R, 4),
        })
    return {"ok": True, "mode": "signal", "signals": out}


def main():
    try:
        payload = json.loads(sys.stdin.read())
        if payload.get("mode") == "signal":
            out = evaluate_now(payload["spec"], payload["series"])
        else:
            out = run(payload["spec"], payload["series"])
    except Exception as e:  # noqa: BLE001 — the Node side surfaces this verbatim
        out = {"ok": False, "error": str(e)}
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    main()
