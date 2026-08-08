"""Smart Money Concepts primitives — market structure, imbalance, order blocks.

Only the parts of SMC that can be computed the same way twice are here. The
discretionary parts (which order block is "the" one, whether a sweep "counts")
are exactly where a backtest starts describing the person who wrote it rather
than the market, so they are left out.

Everything is causal: each function reads bars up to the current index and never
looks forward. Swings are confirmed with a lag of `depth` bars, which is honest —
you cannot know a bar was a swing high until the bars after it exist.

Definitions used (stated because SMC has several competing ones):
  swing high/low  a bar whose high/low exceeds `depth` bars either side
  BOS             close beyond the last confirmed swing in the SAME direction as
                  the prevailing structure — continuation
  CHoCH           the first close beyond the last confirmed swing AGAINST the
                  prevailing structure — potential reversal
  FVG             three-bar imbalance: bar1.high < bar3.low (bullish) or
                  bar1.low > bar3.high (bearish); the gap is "open" until price
                  trades back through it
  order block     the last opposite-colour candle before the impulse that caused
                  a BOS; its range is the zone
"""
import numpy as np
import pandas as pd


def swing_points(df: pd.DataFrame, depth: int = 3):
    """Confirmed swing highs/lows as (index_position, price) lists.

    A swing at i is only confirmed once `depth` bars exist after it, so the last
    `depth` bars never produce one. That lag is the honest cost of the concept.
    """
    highs, lows = [], []
    h = df["high"].to_numpy()
    l = df["low"].to_numpy()
    n = len(df)
    for i in range(depth, n - depth):
        window_h = h[i - depth:i + depth + 1]
        window_l = l[i - depth:i + depth + 1]
        if h[i] == window_h.max() and (window_h.argmax() == depth):
            highs.append((i, float(h[i])))
        if l[i] == window_l.min() and (window_l.argmin() == depth):
            lows.append((i, float(l[i])))
    return highs, lows


def structure(df: pd.DataFrame, depth: int = 3) -> dict:
    """Current market structure from the most recent confirmed swings.

    Returns bias ('bullish'/'bearish'/None), the last BOS/CHoCH event, and the
    swing levels price would have to break next in either direction.
    """
    highs, lows = swing_points(df, depth)
    if len(highs) < 2 or len(lows) < 2:
        return {"bias": None, "event": None, "next_up": None, "next_down": None}

    # Higher highs + higher lows = bullish structure, and the mirror for bearish.
    hh = highs[-1][1] > highs[-2][1]
    hl = lows[-1][1] > lows[-2][1]
    lh = highs[-1][1] < highs[-2][1]
    ll = lows[-1][1] < lows[-2][1]
    if hh and hl:
        bias = "bullish"
    elif lh and ll:
        bias = "bearish"
    else:
        bias = None

    close = float(df["close"].iloc[-1])
    last_high = highs[-1][1]
    last_low = lows[-1][1]

    # An event fires when the CURRENT close is beyond the last confirmed swing.
    event = None
    if close > last_high:
        event = "BOS_up" if bias == "bullish" else "CHoCH_up"
    elif close < last_low:
        event = "BOS_down" if bias == "bearish" else "CHoCH_down"

    return {
        "bias": bias,
        "event": event,
        "next_up": last_high,
        "next_down": last_low,
        "swing_high_idx": highs[-1][0],
        "swing_low_idx": lows[-1][0],
    }


def fair_value_gaps(df: pd.DataFrame, lookback: int = 40, max_open: int = 5):
    """Unfilled three-bar imbalances, newest first.

    A gap counts as filled once any later bar trades into it; only still-open
    gaps are returned, since a filled gap is history rather than a live level.
    """
    h = df["high"].to_numpy()
    l = df["low"].to_numpy()
    n = len(df)
    out = []
    start = max(2, n - lookback)
    for i in range(start, n):
        # bullish gap: bar i-2 high below bar i low
        if h[i - 2] < l[i]:
            lo, hi = float(h[i - 2]), float(l[i])
            filled = bool((l[i + 1:] <= lo).any()) if i + 1 < n else False
            if not filled:
                out.append({"type": "bullish", "low": lo, "high": hi, "index": i})
        elif l[i - 2] > h[i]:
            lo, hi = float(h[i]), float(l[i - 2])
            filled = bool((h[i + 1:] >= hi).any()) if i + 1 < n else False
            if not filled:
                out.append({"type": "bearish", "low": lo, "high": hi, "index": i})
    out.reverse()
    return out[:max_open]


def order_block(df: pd.DataFrame, direction: str, lookback: int = 30):
    """Last opposite-colour candle before the most recent impulse in `direction`.

    'Impulse' = a bar whose range exceeds twice the median of the lookback, which
    keeps the definition mechanical instead of eyeballed.
    """
    if len(df) < lookback + 3:
        return None
    sub = df.iloc[-lookback:]
    rng = (sub["high"] - sub["low"]).to_numpy()
    med = float(np.median(rng)) or 0.0
    if med <= 0:
        return None
    o = sub["open"].to_numpy()
    c = sub["close"].to_numpy()
    for i in range(len(sub) - 1, 0, -1):
        impulsive = rng[i] > 2 * med
        if not impulsive:
            continue
        if direction == "bullish" and c[i] > o[i]:
            for j in range(i - 1, -1, -1):
                if c[j] < o[j]:
                    return {"type": "bullish", "low": float(sub["low"].iloc[j]),
                            "high": float(sub["high"].iloc[j])}
        if direction == "bearish" and c[i] < o[i]:
            for j in range(i - 1, -1, -1):
                if c[j] > o[j]:
                    return {"type": "bearish", "low": float(sub["low"].iloc[j]),
                            "high": float(sub["high"].iloc[j])}
    return None


def analyse(df: pd.DataFrame, depth: int = 3) -> dict:
    """Everything above, plus where price sits relative to it."""
    st = structure(df, depth)
    gaps = fair_value_gaps(df)
    close = float(df["close"].iloc[-1])
    in_gap = None
    for g in gaps:
        if g["low"] <= close <= g["high"]:
            in_gap = g["type"]
            break
    ob = order_block(df, "bullish" if st["bias"] == "bullish" else "bearish")
    in_ob = bool(ob and ob["low"] <= close <= ob["high"])
    return {
        "bias": st["bias"],
        "event": st["event"],
        "next_up": st["next_up"],
        "next_down": st["next_down"],
        "open_gaps": len(gaps),
        "in_gap": in_gap,
        "in_order_block": in_ob,
        "order_block": ob,
    }


def agrees_with(smc: dict, side: str) -> bool:
    """Does the structure support trading this direction?"""
    if side == "BUY":
        return smc.get("bias") == "bullish"
    if side == "SELL":
        return smc.get("bias") == "bearish"
    return False
