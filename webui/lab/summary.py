"""Plain-language summary of a backtest: where it stands and what to improve.

Every number here is computed from the test's own trades, so the summary is
exact and the same test always gives the same summary. Nothing is guessed.
(The optional AI write-up in explain.py only rewords these facts.)

Output:
    headline     one sentence
    stand        a few sentences: the verdict in plain words
    findings     [{area, level, text}]  level: good | warn | bad | info
    next_steps   ordered suggestions, each tied to a finding
    stats        the raw numbers behind the text
"""
import math

import numpy as np
import pandas as pd

MIN_GROUP = 10          # a time-of-day / weekday / regime bucket needs this many trades
WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def _r(v, d=2):
    return f"{'+' if v > 0 else ''}{v:.{d}f}R"


def _adx(df: pd.DataFrame, n: int = 14) -> np.ndarray:
    h, l, c = df["high"], df["low"], df["close"]
    up, dn = h.diff(), -l.diff()
    plus = np.where((up > dn) & (up > 0), up, 0.0)
    minus = np.where((dn > up) & (dn > 0), dn, 0.0)
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / n, adjust=False).mean()
    pdi = 100 * pd.Series(plus, index=df.index).ewm(alpha=1 / n, adjust=False).mean() / atr
    mdi = 100 * pd.Series(minus, index=df.index).ewm(alpha=1 / n, adjust=False).mean() / atr
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)
    return dx.ewm(alpha=1 / n, adjust=False).mean().to_numpy()


def _atr_pct(df: pd.DataFrame, n: int = 14) -> np.ndarray:
    h, l, c = df["high"], df["low"], df["close"]
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    return (tr.ewm(alpha=1 / n, adjust=False).mean() / c * 100).to_numpy()


def _groups(trades, key):
    g = {}
    for t in trades:
        g.setdefault(key(t), []).append(t["r_net"])
    return {k: (len(v), float(np.mean(v))) for k, v in g.items()}


def _best_worst(groups, label):
    big = {k: v for k, v in groups.items() if v[0] >= MIN_GROUP}
    if len(big) < 2:
        return None
    best = max(big.items(), key=lambda kv: kv[1][1])
    worst = min(big.items(), key=lambda kv: kv[1][1])
    if best[1][1] - worst[1][1] < 0.3:
        return None
    return best, worst


def build(df, trades, m_all, m_first, m_recent, p_beat, verdict_code, fee, market="other", timeframe=None):
    """trades: the full list from backtest.simulate (with bar indexes i/x)."""
    n = m_all.get("n", 0)
    F, steps = [], []

    def add(area, level, text, step=None):
        F.append({"area": area, "level": level, "text": text})
        if step and step not in steps:
            steps.append(step)

    if n == 0:
        return {"headline": "No trades: the strategy never fired on this history.",
                "stand": ["With no trades there is nothing to judge. Its conditions may be too strict for this "
                          "instrument and timeframe, or it needs more history."],
                "findings": [], "next_steps": ["Test a longer history or another timeframe, or loosen one condition at a time."],
                "stats": {"n": 0}}

    r = np.array([t["r_net"] for t in trades])
    wins, losses = r[r > 0], r[r <= 0]
    avg_win = float(wins.mean()) if len(wins) else 0.0
    avg_loss = float(losses.mean()) if len(losses) else 0.0
    win = m_all["win_pct"]
    be_win = abs(avg_loss) / (avg_win + abs(avg_loss)) * 100 if (avg_win + abs(avg_loss)) > 0 else None
    gross, net, fee_r = m_all["avg_gross"], m_all["avg_net"], m_all["fee_r"]

    # ---- where it stands -------------------------------------------------
    stand = []
    if verdict_code == "few":
        stand.append(f"Only {n} trades, too few to tell skill from luck (aim for 30 or more).")
    if net > 0:
        stand.append(f"It made {_r(net)} per trade after costs over {n} trades ({_r(m_all['total_net'], 1)} in total).")
    else:
        stand.append(f"It lost {_r(net)} per trade after costs over {n} trades ({_r(m_all['total_net'], 1)} in total).")
    if m_all.get("ci_low") is not None and n >= 10:
        if m_all["ci_low"] > 0:
            stand.append(f"The likely range of its true average ({_r(m_all['ci_low'])} to {_r(m_all['ci_high'])}) is above zero.")
        elif m_all["ci_high"] < 0:
            stand.append(f"Even the best case of its likely range ({_r(m_all['ci_low'])} to {_r(m_all['ci_high'])}) is a loss.")
        else:
            stand.append(f"Its likely true average ranges from {_r(m_all['ci_low'])} to {_r(m_all['ci_high'])}, "
                         f"so it could be a winner or a loser: the test cannot tell yet.")

    # ---- costs -------------------------------------------------------------
    med_risk = float(np.median([t["risk_pct"] for t in trades]))
    if gross > 0 and net <= 0:
        add("Costs", "bad", f"Before costs it made {_r(gross)} per trade, but costs of {fee_r:.2f}R per trade turned it into a loss. "
            f"The signal finds moves; the trades are too small for the fees.",
            "Cut the cost per trade in R: test a higher timeframe or wider stops (and targets), so each trade risks more than the fee.")
    elif fee_r > 0.2:
        add("Costs", "warn", f"Costs take {fee_r:.2f}R per trade. The median stop is {med_risk:.2f}% away and the round trip costs "
            f"{fee * 100:.2f}%, so the fee is about {fee * 100 / med_risk * 100:.0f}% of each trade's risk.",
            "Costs are heavy: try a higher timeframe or fewer, larger trades.")
    else:
        add("Costs", "good", f"Costs are modest at {fee_r:.2f}R per trade (median stop {med_risk:.2f}% away).")

    # ---- win rate vs payoff ----------------------------------------------
    if be_win is not None and len(wins) and len(losses):
        lvl = "good" if win >= be_win + 3 else "bad" if win < be_win - 3 else "warn"
        add("Win rate vs payoff", lvl,
            f"It wins {win:.0f}% of trades. Wins average {_r(avg_win)} and losses {_r(avg_loss)}, so it needs to win "
            f"{be_win:.0f}% to break even.",
            ("Wins are too small for the win rate: let winners run further (wider target or a trailing stop) or cut losers sooner."
             if lvl != "good" and avg_win < abs(avg_loss) else
             "It loses too often for its payoff: add a filter that removes the weakest entries (trend, volatility or time of day)."
             if lvl != "good" else None))

    # ---- how trades end ---------------------------------------------------
    outs = {}
    for t in trades:
        outs.setdefault(t["outcome"], []).append(t["r_net"])
    share = {k: len(v) / n * 100 for k, v in outs.items()}
    names = {"stop": "hit the stop", "target": "hit the target", "time": "ran out of time", "exit": "closed on an exit signal",
             "trail": "hit the trailing stop"}
    parts = ", ".join(f"{share[k]:.0f}% {names.get(k, k)}" for k in sorted(share, key=lambda k: -share[k]))
    time_share = share.get("time", 0)
    if time_share >= 40:
        tr = float(np.mean(outs["time"]))
        add("How trades end", "warn", f"Trades: {parts}. Many run out of time (averaging {_r(tr)}): the target is far for the "
            f"holding period.",
            "Many trades time out: raise max_bars or bring the target closer, then compare.")
    elif share.get("stop", 0) >= 65:
        add("How trades end", "warn", f"Trades: {parts}. Most end at the stop: entries are early or the stop sits inside normal noise.",
            "Most trades are stopped out: wait for confirmation before entering, or place the stop beyond recent swings.")
    else:
        add("How trades end", "info", f"Trades: {parts}.")

    # ---- stop size vs volatility ------------------------------------------
    try:
        atrp = _atr_pct(df)
        ratios = [t["risk_pct"] / atrp[t["i"] - 1] for t in trades if t["i"] >= 1 and atrp[t["i"] - 1] > 0]
        if ratios:
            med = float(np.median(ratios))
            if med < 0.8:
                add("Stop size", "warn", f"The median stop is {med:.1f} x the average bar range (ATR): inside ordinary noise.",
                    "Stops are tighter than one ATR: test a stop of 1-2 ATR so normal wiggles do not take you out.")
            else:
                add("Stop size", "info", f"The median stop is {med:.1f} x ATR.")
    except Exception:
        pass

    # ---- long vs short ------------------------------------------------------
    sides = _groups(trades, lambda t: t["side"])
    if len(sides) == 2:
        (ln, la), (sn, sa) = sides.get("LONG", (0, 0)), sides.get("SHORT", (0, 0))
        txt = f"Longs: {ln} trades at {_r(la)}; shorts: {sn} trades at {_r(sa)}."
        if min(ln, sn) >= MIN_GROUP and (la > 0) != (sa > 0):
            good, bad = ("longs", "shorts") if la > sa else ("shorts", "longs")
            add("Long vs short", "warn", txt + f" Only the {good} work here.",
                f"Test it {good}-only (or only with the higher-timeframe trend). Check it holds on other instruments before trusting it.")
        else:
            add("Long vs short", "info", txt)

    # ---- older vs recent ----------------------------------------------------
    fn, rn = m_first.get("n", 0), m_recent.get("n", 0)
    if fn and rn:
        fa, ra = m_first["avg_net"], m_recent["avg_net"]
        txt = f"First 70% of the history: {_r(fa)} over {fn} trades; most recent 30%: {_r(ra)} over {rn} trades."
        if fa > 0 and ra <= 0:
            add("Older vs recent", "bad", txt + " It worked in the past but not lately: the market may have changed, or the "
                "earlier result was luck.", "It stopped working recently: test it on other instruments before spending more time on it.")
        elif fa <= 0 and ra > 0:
            add("Older vs recent", "warn", txt + " Better lately, but a short recent stretch is weak evidence.")
        elif fa > 0 and ra > 0:
            add("Older vs recent", "good", txt + " It held up on the recent data.")
        else:
            add("Older vs recent", "info", txt)

    # ---- dependence on a few trades -------------------------------------
    if m_all["total_net"] > 0 and n >= 10:
        top = np.sort(r)[::-1][:5].sum()
        rest = m_all["total_net"] - top
        if rest <= 0:
            add("Few big wins", "warn", f"Its best 5 trades made {_r(top, 1)}; without them it would be at {_r(rest, 1)}. The result rests on a handful of trades.",
                "Results depend on a few trades: test more history to see whether such wins recur.")
        else:
            add("Few big wins", "good", f"Without its best 5 trades it would still be at {_r(rest, 1)}.")

    # ---- drawdown -------------------------------------------------------------
    add("Drawdown", "info" if m_all["max_dd"] < 10 else "warn",
        f"Worst drop from a peak: {m_all['max_dd']:.1f}R. Longest losing streak: {m_all['worst_streak']} trades. "
        f"Risking 1% per trade, that is a drop of about {m_all['max_dd']:.0f}%.")

    # ---- when it works --------------------------------------------------------
    intraday = timeframe in ("5m", "15m", "1h", "4h")
    tz = "Asia/Kolkata" if market == "india" else "UTC"
    stamp = lambda t: pd.Timestamp(t["entry_time"], unit="ms", tz="UTC").tz_convert(tz)
    if intraday and timeframe != "4h":
        bw = _best_worst(_groups(trades, lambda t: stamp(t).hour), "hour")
        if bw:
            (bh, (bn, ba)), (wh, (wn, wa)) = bw
            add("Time of day", "info", f"Best entry hour ({'IST' if tz != 'UTC' else 'UTC'}): {bh:02d}:00 at {_r(ba)} over {bn} trades; "
                f"worst: {wh:02d}:00 at {_r(wa)} over {wn} trades.",
                f"Try skipping entries around {wh:02d}:00 {'IST' if tz != 'UTC' else 'UTC'}, then confirm on fresh data.")
    if True:   # weekday applies to every timeframe
        bw = _best_worst(_groups(trades, lambda t: stamp(t).weekday()), "day")
        if bw:
            (bd, (bn, ba)), (wd, (wn, wa)) = bw
            add("Weekday", "info", f"Best day: {WEEKDAYS[bd]} at {_r(ba)} ({bn} trades); worst: {WEEKDAYS[wd]} at {_r(wa)} ({wn} trades). "
                "Weekday patterns are often chance.")

    # ---- trending vs ranging ---------------------------------------------
    try:
        adx = _adx(df)
        reg = _groups([t for t in trades if t["i"] >= 1 and np.isfinite(adx[t["i"] - 1])],
                      lambda t: "trending" if adx[t["i"] - 1] >= 25 else "ranging" if adx[t["i"] - 1] < 20 else "mixed")
        tn, ta = reg.get("trending", (0, 0))
        rgn, rga = reg.get("ranging", (0, 0))
        if tn >= MIN_GROUP and rgn >= MIN_GROUP:
            txt = f"In trending markets (ADX 25+): {_r(ta)} over {tn} trades; in ranging markets (ADX under 20): {_r(rga)} over {rgn} trades."
            if (ta > 0) != (rga > 0) or abs(ta - rga) >= 0.3:
                better = "trending" if ta > rga else "ranging"
                add("Market type", "warn", txt + f" It does clearly better when the market is {better}.",
                    f"Add a market-type filter: trade only when ADX says the market is {better} (ADX {'25+' if better == 'trending' else 'under 20'}).")
            else:
                add("Market type", "info", txt)
    except Exception:
        pass

    # ---- coin flip -------------------------------------------------------------
    if p_beat is not None:
        beat = (1 - p_beat) * 100
        if p_beat <= 0.05:
            add("Vs a coin flip", "good", f"It beat {beat:.0f}% of 300 random-direction runs with the same entries and exits: "
                "the direction calls carry information.")
        else:
            add("Vs a coin flip", "warn", f"It beat only {beat:.0f}% of 300 random-direction runs with the same entries, stops and "
                f"targets. Most of the result comes from where it exits, not from which way it trades.",
                "The direction calls add little: improve the entry signal before tuning exits.")

    if verdict_code == "few":
        steps.insert(0, "Get more trades first: test a longer history, a lower timeframe or more instruments.")
    if not steps:
        steps.append("Confirm it on other instruments and on data it has not seen before trusting it.")
    steps.append("Change one thing at a time and re-test: several changes at once hide which one helped. "
                 "The more variations you try, the more will look good by chance.")

    word = {"promising": "Promising so far", "unsure": "Positive but unproven", "coinflip": "No better than a coin flip",
            "fragile": "Fails on recent data", "loses": "Loses after costs", "few": "Too few trades to judge"}.get(verdict_code, verdict_code)
    bad = [f["area"].lower() for f in F if f["level"] == "bad"]
    head = f"{word}: {_r(net)} per trade after costs over {n} trades, {win:.0f}% wins"
    head += f"; main problem: {bad[0]}." if bad else "."
    return {"headline": head, "stand": stand, "findings": F, "next_steps": steps[:6],
            "stats": {"n": n, "win_pct": win, "avg_win": avg_win, "avg_loss": avg_loss, "breakeven_win_pct": be_win,
                      "avg_gross": gross, "avg_net": net, "fee_r": fee_r, "median_risk_pct": med_risk,
                      "outcomes": {k: round(v, 1) for k, v in share.items()}}}


def progress(prev: dict | None, res: dict) -> dict | None:
    """Compare with the previous logged run of the same strategy, instrument and timeframe."""
    if not prev:
        return None
    a = res["all"]
    now_avg, was = a.get("avg_net"), prev.get("avg_net")
    if now_avg is None or was is None:
        return None
    d = now_avg - was
    same = prev.get("params") == res["params"] and prev.get("bars") == res["data"]["bars"]
    txt = (f"Last run ({pd.Timestamp(prev['at'], unit='ms', tz='UTC').tz_convert('Asia/Kolkata'):%d %b %H:%M}): "
           f"{_r(was)} per trade over {prev.get('n', 0)} trades. Now {_r(now_avg)} over {a.get('n', 0)} trades "
           f"({'better' if d > 0.005 else 'worse' if d < -0.005 else 'about the same'}, {_r(d)}).")
    if same:
        txt += " Same settings and history length, so any change comes from new bars."
    else:
        changed = [k for k in set(res["params"]) | set(prev.get("params") or {})
                   if (prev.get("params") or {}).get(k) != res["params"].get(k)]
        if changed:
            txt += f" Settings changed: {', '.join(sorted(changed))}."
        if prev.get("bars") != res["data"]["bars"]:
            txt += f" History length changed ({prev.get('bars')} -> {res['data']['bars']} bars), so the trades differ too."
    return {"text": txt, "delta": d, "previous_avg": was}
