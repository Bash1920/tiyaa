"""ICT 2022 entry model.

THE SEQUENCE — all four must occur, in order, on closed bars
------------------------------------------------------------
    1. LIQUIDITY SWEEP     price takes out a confirmed swing high or low
                           (the stops resting beyond it)
    2. DISPLACEMENT / MSS  an energetic candle immediately after the sweep breaks
                           back through structure in the OPPOSITE direction.
                           "Energetic" is defined, not eyeballed: the candle's
                           range must exceed DISPLACEMENT_ATR x ATR
    3. FVG                 the displacement leaves a three-bar imbalance. That
                           gap is the entry zone
    4. TARGET              the opposing liquidity pool — the swing on the other
                           side that has not yet been taken

WHY THIS ORDER MATTERS
----------------------
Each step is a filter on the one before. A sweep alone is noise; a sweep plus
displacement is a reversal; a sweep plus displacement plus an unfilled gap is a
reversal with a defined place to enter. Checking them out of order — looking for
FVGs first, say — finds hundreds of gaps that have nothing to do with liquidity.

WHAT IS NOT HERE
----------------
No killzone filter. The classic New York window has ZERO overlap with NSE hours
(03:45-10:00 UTC vs 11:00-14:00 UTC), so a hard filter would give NIFTY no
setups at all, permanently. Sessions are TAGGED instead, so whether time-of-day
matters becomes a measurement rather than an assumption. Six filters have
already been rejected on measurement in this project.

Levels are structural: stop beyond the sweep extreme, target at the opposing
pool. R:R therefore varies per setup and means something, unlike a fixed ATR
multiple that reads 2.0 on every signal.
"""
from __future__ import annotations

import pandas as pd

import ict_structure as ict

# A displacement candle must be genuinely energetic, not merely green. Measured
# in ATR so it adapts across instruments and timeframes.
DISPLACEMENT_ATR = 1.2

# How many bars after the sweep the displacement must appear within. Beyond this
# the move is a separate event, not a reaction to the sweep.
MSS_WINDOW = 5

# Buffer beyond the sweep extreme for the stop, as a fraction of the swept leg.
STOP_BUFFER = 0.05

SWING_DEPTH = 3
LOOKBACK = 120

# How long a setup stays actionable after its displacement candle.
#
# An ICT setup is a PENDING ORDER resting at the FVG, so it has to expire. The
# first version of this file reported the most recent sequence found anywhere in
# the lookback, and 3 of its first 4 live signals had ALREADY PLAYED OUT — BTC's
# target was hit 14 bars earlier, ETH had hit both target and stop, XAU's
# displacement was 54 bars back. Those read as actionable trades on screen.
MAX_BARS_SINCE = 12


def _atr(df: pd.DataFrame, period: int = 14) -> float:
    h, l, c = df["high"], df["low"], df["close"].shift(1)
    tr = pd.concat([h - l, (h - c).abs(), (l - c).abs()], axis=1).max(axis=1)
    v = tr.ewm(alpha=1 / period, adjust=False, min_periods=period).mean().iloc[-1]
    return None if pd.isna(v) else float(v)


def session_of(ts) -> str:
    """ICT sessions in UTC. Tagged, never filtered on — see the module docstring."""
    h = ts.hour + ts.minute / 60
    if 0 <= h < 6:    return "asian"
    if 6 <= h < 9:    return "london_kz"
    if 9 <= h < 11:   return "london"
    if 11 <= h < 14:  return "ny_kz"
    if 14 <= h < 21:  return "newyork"
    return "off"


def find_setup(df: pd.DataFrame) -> dict | None:
    """Scan the tail of df for a completed ICT 2022 sequence."""
    if len(df) < 60:
        return {"skip": "not enough history for swing structure"}

    atr = _atr(df)
    if not atr or atr <= 0:
        return {"skip": "ATR unavailable"}

    highs, lows = ict.swing_points(df, depth=SWING_DEPTH)
    if len(highs) < 2 or len(lows) < 2:
        return {"skip": "too few confirmed swings"}

    h = df["high"].to_numpy()
    l = df["low"].to_numpy()
    o = df["open"].to_numpy()
    c = df["close"].to_numpy()
    n = len(df)

    # Walk backwards over recent bars looking for the most recent completed
    # sequence. Only bars with room for a displacement after them can qualify.
    for i in range(n - 2, max(n - LOOKBACK, SWING_DEPTH * 2), -1):

        # --- 1. SWEEP -------------------------------------------------------
        # Did bar i take out a swing that was CONFIRMED before it?
        prior_highs = [(idx, p) for idx, p in highs if idx < i - SWING_DEPTH]
        prior_lows = [(idx, p) for idx, p in lows if idx < i - SWING_DEPTH]
        if not prior_highs or not prior_lows:
            continue

        swept_high_idx, swept_high = prior_highs[-1]
        swept_low_idx, swept_low = prior_lows[-1]

        took_high = h[i] > swept_high
        took_low = l[i] < swept_low
        if took_high == took_low:          # neither, or both — not a clean sweep
            continue

        side = "SELL" if took_high else "BUY"
        sweep_extreme = float(h[i]) if took_high else float(l[i])

        # --- 2. DISPLACEMENT / MSS -----------------------------------------
        disp = None
        for j in range(i + 1, min(i + 1 + MSS_WINDOW, n)):
            rng = h[j] - l[j]
            if rng < DISPLACEMENT_ATR * atr:
                continue
            # Must travel AGAINST the sweep — that is the shift in character.
            bearish = c[j] < o[j]
            if (side == "SELL" and bearish) or (side == "BUY" and not bearish):
                disp = j
                break
        if disp is None:
            continue

        # --- 3. FVG left by the displacement --------------------------------
        # Three-bar imbalance centred on the displacement candle.
        fvg = None
        if disp + 1 < n:
            if side == "BUY" and h[disp - 1] < l[disp + 1]:
                fvg = {"low": float(h[disp - 1]), "high": float(l[disp + 1])}
            elif side == "SELL" and l[disp - 1] > h[disp + 1]:
                fvg = {"low": float(h[disp + 1]), "high": float(l[disp - 1])}
        if fvg is None:
            continue

        # --- 4. TARGET: the opposing pool that has NOT been taken -----------
        if side == "BUY":
            pool = [p for idx, p in highs if idx < i and p > c[-1]]
            target = min(pool) if pool else None
        else:
            pool = [p for idx, p in lows if idx < i and p < c[-1]]
            target = max(pool) if pool else None
        if target is None:
            continue

        # Entry at the FVG edge price would first touch on its way back.
        entry = fvg["high"] if side == "BUY" else fvg["low"]
        leg = abs(sweep_extreme - entry)
        stop = (sweep_extreme - STOP_BUFFER * leg) if side == "BUY" \
            else (sweep_extreme + STOP_BUFFER * leg)

        risk = abs(entry - stop)
        reward = abs(target - entry)
        if risk <= 0:
            continue
        if (side == "BUY" and target <= entry) or (side == "SELL" and target >= entry):
            continue

        # --- INVALIDATION: is this setup still live? ------------------------
        # Everything after the displacement decides whether the pending order
        # is still resting or has already been consumed.
        after = df.iloc[disp + 1:]
        bars_since = n - 1 - disp
        if bars_since > MAX_BARS_SINCE:
            continue
        if len(after):
            hi_a = after["high"].to_numpy()
            lo_a = after["low"].to_numpy()
            if side == "BUY":
                if (lo_a <= stop).any():        # stop taken before the entry filled
                    continue
                if (hi_a >= target).any():      # target already reached — trade is over
                    continue
            else:
                if (hi_a >= stop).any():
                    continue
                if (lo_a <= target).any():
                    continue

        px = float(c[-1])
        in_fvg = fvg["low"] <= px <= fvg["high"]
        # Price beyond the far edge of the gap without filling it means the move
        # left without us; the order will not be reached.
        if side == "BUY" and px < fvg["low"]:
            continue
        if side == "SELL" and px > fvg["high"]:
            continue

        return {
            "in_fvg": in_fvg,
            "side": side,
            "entry": entry, "stop": stop, "target": target,
            "risk": risk, "reward": reward, "rr": reward / risk,
            "swept": "high" if took_high else "low",
            "swept_level": swept_high if took_high else swept_low,
            "sweep_extreme": sweep_extreme,
            "sweep_index": i,
            "displacement_index": disp,
            "displacement_atr": (h[disp] - l[disp]) / atr,
            "fvg": fvg,
            "bars_since": n - 1 - disp,
            "session": session_of(df.index[i]) if hasattr(df.index[i], "hour") else "unknown",
        }

    return {"skip": "no completed sweep -> displacement -> FVG sequence"}


def analyse(df: pd.DataFrame, symbol: str, timeframe: str) -> dict:
    base = {
        "symbol": symbol, "timeframe": timeframe,
        "engine": "ict", "model_version": "ict-2022",
        "entry_price": float(df["close"].iloc[-1]),
        "target_price": None, "stop_loss": None, "risk_reward_ratio": None,
    }
    setup = find_setup(df)
    if setup is None or "skip" in setup:
        return {**base, "signal": "HOLD", "confidence": 0,
                "reason": f"No ICT 2022 setup: {(setup or {}).get('skip', 'unknown')}"}

    rr = setup["rr"]
    # Confidence from the setup's own geometry — how forceful the displacement
    # was and how much room the trade has. Not a model's opinion, and not a
    # probability of profit.
    conf = min(95.0, 40 + 15 * min(rr, 3.0) + 10 * min(setup["displacement_atr"], 3.0))

    reason = (f"Swept the {setup['swept']} at {setup['swept_level']:.4f}, then a "
              f"{setup['displacement_atr']:.1f}x ATR displacement broke structure "
              f"{'down' if setup['side'] == 'SELL' else 'up'} and left an FVG at "
              f"{setup['fvg']['low']:.4f}-{setup['fvg']['high']:.4f}. "
              f"{setup['side']} toward {setup['target']:.4f}. "
              + ("Price is IN the entry zone now."
                 if setup.get("in_fvg") else
                 f"Price has not reached the entry zone yet ({setup['bars_since']} bars since displacement)."))
    if rr < 1.0:
        reason += f". WARNING: reward:risk is {rr:.2f} — risks more than it can win"

    return {
        **base,
        "signal": setup["side"],
        "confidence": round(conf, 1),
        "reason": reason,
        "entry_price": round(setup["entry"], 6),
        "target_price": round(setup["target"], 6),
        "stop_loss": round(setup["stop"], 6),
        "risk_reward_ratio": round(rr, 3),
        "status": "armed" if setup.get("in_fvg") else "waiting",
        "key_factors": [
            f"swept {setup['swept']} liquidity",
            f"{setup['displacement_atr']:.1f}x ATR displacement (MSS)",
            "FVG entry zone",
            "price IS in the FVG now" if setup.get("in_fvg") else "waiting for price to reach the FVG",
            f"session: {setup['session']}",
            f"R:R {rr:.2f}",
        ],
        "ict": {
            "swept": setup["swept"],
            "swept_level": round(setup["swept_level"], 6),
            "sweep_extreme": round(setup["sweep_extreme"], 6),
            "fvg_low": round(setup["fvg"]["low"], 6),
            "fvg_high": round(setup["fvg"]["high"], 6),
            "displacement_atr": round(setup["displacement_atr"], 2),
            "bars_since_displacement": setup["bars_since"],
            "session": setup["session"],
            "in_fvg": bool(setup.get("in_fvg")),
        },
    }
