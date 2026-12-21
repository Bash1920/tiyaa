"""Live paper record for TWS Scalping: every signal as it happens, followed to its end.

Paper only; nothing is ever ordered. While the web UI runs, a background thread
reads the TWS board every minute for NIFTY and BANKNIFTY during the NSE
session, and for anything opened in the panel in the last two hours (each in
its own market's hours). A BUY or SELL on 5m, 15m or 1h whose bar has just
closed is logged once to tws/signals.jsonl (git-ignored), with the sentiment
lean at that moment.

Scoring follows the Strategy Lab's rules, so the live record and the past-data
measurement can be compared:
    entry   the next bar's open
    stop    the indicator's line at the signal (a bar touching it exits there)
    exit    the opposite signal, at the next bar's open
    NSE     anything still open at 15:30 is closed at the session's last bar
    result  in R (the distance to the stop), after the market's round-trip cost
"""
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd

from lab import data as labdata, utbot
from sentiment import tracker as sent_tracker
from . import service

HERE = Path(__file__).resolve().parent
LOG = HERE / "signals.jsonl"
SCORED = HERE / "scored.json"      # finished outcomes, kept once their bars scroll out of the feed
LIVE_TFS = ["5m", "15m", "1h"]
WATCH = ["NIFTY", "BANKNIFTY"]
_lock = threading.Lock()
_viewed: dict = {}
lean_for = None      # set by app.py: symbol -> the sentiment lean now (or None)


def _records():
    if not LOG.exists():
        return []
    out = []
    for line in LOG.read_text().splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def _open_now(symbol: str) -> bool:
    """The instrument's market is open (NSE / MCX sessions and holidays, forex and gold weekends)."""
    kind = service.session(symbol)[0]
    return sent_tracker.market_open({"indian": kind == "nse", "mcx": kind == "mcx",
                                     "resolved": labdata.classify(symbol)[1]})


def record(board: dict) -> list:
    """Log fresh BUY / SELL signals from a board. Returns the new records."""
    sym = board["symbol"]
    if not _open_now(sym):
        return []
    now = time.time() * 1000
    new = []
    with _lock:
        seen = {r["id"] for r in _records()}
        for f in board["frames"]:
            tf = f["timeframe"]
            if tf not in LIVE_TFS or f.get("error") or f.get("signal") not in ("BUY", "SELL"):
                continue
            # Only a bar that has just closed: an old flip found after a restart is not a live signal.
            if now - (f["bar_time"] + service.TF_MS[tf]) > service.TF_MS[tf] + 3 * 60_000:
                continue
            rid = f"{sym}|{tf}|{f['bar_time']}"
            if rid in seen:
                continue
            lean = None
            try:
                lean = lean_for(sym) if lean_for else None
            except Exception:
                pass
            rec = {"id": rid, "at": int(now), "symbol": sym, "tf": tf, "side": f["signal"],
                   "bar_time": f["bar_time"], "close": f["close"], "stop": f["stop"], "lean": lean,
                   "market": board["market"], "fee": labdata.DEFAULT_FEE[board["market"]],
                   "params": board.get("params")}
            with LOG.open("a") as fh:
                fh.write(json.dumps(rec) + "\n")
            seen.add(rid)
            new.append(rec)
    return new


def _agree(side, lean):
    if lean not in ("bullish", "bearish", "mixed"):
        return "unknown"
    if lean == "mixed":
        return "mixed"
    return "agree" if (side == "BUY") == (lean == "bullish") else "disagree"


def score(rec: dict, df: pd.DataFrame, now_ms: float | None = None) -> dict:
    """Outcome of one logged signal on the bars that followed it (same rules as the Lab)."""
    now_ms = now_ms or time.time() * 1000
    s = 1 if rec["side"] == "BUY" else -1
    sig_t = pd.Timestamp(rec["bar_time"], unit="ms", tz="UTC")
    if not len(df) or sig_t < df.index[0]:
        return {"status": "void", "note": "its bars are no longer in the feed"}
    after = df[df.index > sig_t]
    if not len(after):
        return {"status": "open", "note": "waiting for the next bar"}
    entry = float(after["open"].iloc[0])
    stop = float(rec["stop"])
    risk = (entry - stop) * s
    if risk <= 0:
        return {"status": "void", "note": "opened beyond the stop (gap)"}
    st = utbot.state(df, *(rec.get("params") or utbot.DEFAULTS).values())
    flip = (st["sell"] if s > 0 else st["buy"]).reindex(df.index).fillna(False)
    kind, tz, _, (ch, cm) = service.session(rec["symbol"])
    idx = list(after.index)
    for k, t in enumerate(idx):
        bar = after.loc[t]
        if (bar["low"] <= stop) if s > 0 else (bar["high"] >= stop):
            return _done(rec, entry, stop, stop, risk, "stop", t)
        if bool(flip.get(t, False)):
            if k + 1 < len(idx):
                return _done(rec, entry, stop, float(after["open"].iloc[k + 1]), risk, "opposite signal", idx[k + 1])
            return {"status": "open", "note": "opposite signal; exits at the next open", "entry": entry}
        if kind == "nse":
            close_t = t.tz_convert(tz).normalize() + pd.Timedelta(hours=ch, minutes=cm)
            nxt = idx[k + 1] if k + 1 < len(idx) else None
            if (nxt is not None and nxt >= close_t) or (nxt is None and now_ms >= close_t.timestamp() * 1000):
                return _done(rec, entry, stop, float(bar["close"]), risk, "session close", t)
    last = float(after["close"].iloc[-1])
    return {"status": "open", "entry": entry, "open_r": (last - entry) * s / risk, "note": "in the trade"}


def _done(rec, entry, stop, exit_px, risk, how, t):
    s = 1 if rec["side"] == "BUY" else -1
    gross = (exit_px - entry) * s / risk
    cost = rec["fee"] * entry / risk
    return {"status": "closed", "entry": entry, "exit": exit_px, "how": how, "r_gross": gross,
            "r": gross - cost, "exit_time": int(t.timestamp() * 1000)}


def _load_scored() -> dict:
    try:
        return json.loads(SCORED.read_text())
    except (OSError, ValueError):
        return {}


def _save_scored(d: dict):
    with _lock:
        SCORED.write_text(json.dumps(d))


def _summ(rows):
    n = len(rows)
    if not n:
        return {"n": 0}
    rs = [x["r"] for x in rows]
    return {"n": n, "wins": sum(r > 0 for r in rs), "win_pct": round(sum(r > 0 for r in rs) / n * 100, 1),
            "avg_r": sum(rs) / n, "total_r": sum(rs)}


def stats(symbol: str) -> dict:
    symbol = symbol.upper()
    recs = [r for r in _records() if r["symbol"] == symbol]
    out = {"symbol": symbol, "since": recs[0]["at"] if recs else None, "tfs": {}}
    for tf in LIVE_TFS:
        mine = [r for r in recs if r["tf"] == tf]
        if not mine:
            out["tfs"][tf] = {"n": 0, "open": 0, "recent": []}
            continue
        try:
            df, _ = service.live_bars(symbol, tf, 1000)
        except Exception as e:
            out["tfs"][tf] = {"n": 0, "open": 0, "error": str(e)[:200], "recent": []}
            continue
        done = _load_scored()
        scored = []
        for r in mine:
            res = done.get(r["id"]) or score(r, df)
            if res["status"] == "closed" and r["id"] not in done:
                done[r["id"]] = res
                _save_scored(done)
            scored.append(dict(r, **res))
        closed = [x for x in scored if x["status"] == "closed"]
        by = {k: _summ([x for x in closed if _agree(x["side"], x.get("lean")) == k])
              for k in ("agree", "disagree", "mixed", "unknown")}
        out["tfs"][tf] = dict(_summ(closed), open=sum(x["status"] == "open" for x in scored),
                              void=sum(x["status"] == "void" for x in scored), by_sentiment=by,
                              recent=[{k: x.get(k) for k in ("side", "bar_time", "close", "stop", "lean", "status",
                                                             "r", "how", "open_r", "note")} for x in scored[-5:]][::-1])
    return out


def viewed(symbol: str):
    _viewed[symbol.upper()] = time.time()


def _loop():
    while True:
        try:
            recent = [s for s, t in list(_viewed.items()) if time.time() - t < 2 * 3600]
            for sym in dict.fromkeys(WATCH + recent):
                try:
                    if not _open_now(sym):
                        continue
                    for r in record(service.board(sym, measure=False, tfs=LIVE_TFS)):
                        print(f"[tws] {r['symbol']} {r['tf']} {r['side']} at {r['close']} (stop {r['stop']:.2f}, lean {r['lean']})", flush=True)
                except Exception as e:       # one instrument failing must not stop the others
                    print(f"[tws] {sym}: {e.__class__.__name__}: {e}", flush=True)
        except Exception as e:
            print(f"[tws] loop: {e}", flush=True)
        time.sleep(60)


def start_background():
    threading.Thread(target=_loop, name="tws-logger", daemon=True).start()
