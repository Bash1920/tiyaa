"""System health: is Tiyaa collecting what it needs, and is anything stale?

Each check -> {"key", "name", "ok", "level", "detail"}; level is "bad" (data is being
lost or a server is down), "warn" (stale or needs your attention) or "info".
Read by /api/status and the side panel, which shows only the problems.
"""
import json
import os
import shutil
import subprocess
import time
from datetime import datetime, timedelta
from pathlib import Path

import requests

from lab import TIYAA_URL
from lab import data as labdata
from sentiment import chains, service

ROOT = Path(__file__).resolve().parent.parent
PLIST = Path.home() / "Library" / "LaunchAgents" / "com.tiyaa.start.plist"


def _check(key, name, ok, level, detail):
    return {"key": key, "name": name, "ok": bool(ok), "level": "ok" if ok else level, "detail": detail}


def _age_h(path):
    return (time.time() - path.stat().st_mtime) / 3600 if path.exists() else None


def _chains_today(now):
    """Snapshots expected so far today vs saved, per index (NSE trading days only)."""
    if now.weekday() >= 5 or not service.traded_today("nse", now):
        return None
    m = now.hour * 60 + now.minute
    first, last = 9 * 60 + 15, 15 * 60 + 30
    if m < first + 20:
        return None                                   # too early to expect any
    expected = (min(m, last) - first) // 15           # slots fully past, allowing one in progress
    today = now.date().isoformat()
    saved = {}
    for sym in chains.SYMBOLS:
        n = 0
        for p in sorted(chains.DIR.glob(f"{sym}-{now:%Y-%m}.jsonl")) if chains.DIR.exists() else []:
            for line in p.read_text().splitlines():
                try:
                    at = json.loads(line)["at"]
                except (ValueError, KeyError):
                    continue
                if datetime.fromtimestamp(at / 1000, service.IST).date().isoformat() == today:
                    n += 1
        saved[sym] = n
    return expected, saved


def checks():
    now = datetime.now(service.IST)
    out = []

    # servers
    try:
        ok = requests.get(f"{TIYAA_URL}/health", timeout=5).ok
    except requests.RequestException:
        ok = False
    out.append(_check("backend", "Backend (port 3000)", ok, "bad",
                      "running" if ok else 'not reachable: run  cd ~/"Tiyaa MCP" && ./start.sh'))
    if ok:
        try:
            g = requests.get(f"{TIYAA_URL}/api/v1/quote/status", timeout=5).json()
            signed = bool(g.get("enabled") and g.get("token_ok"))
        except Exception:
            g, signed = {}, False
        out.append(_check("groww", "Groww live quotes", signed, "warn",
                           "signed in" if signed else "not signed in (no key, or the daily token failed): Indian quotes fall back to Upstox/Yahoo"))

    # option chains: lost for good if missed
    ct = _chains_today(now) if ok else None
    if ct:
        expected, saved = ct
        short = {s: n for s, n in saved.items() if n < expected - 1}
        out.append(_check("chains", "Option-chain saving (today)", not short, "bad",
                          ", ".join(f"{s} {n} of {expected}" for s, n in saved.items())
                          + ("" if not short else ": snapshots are being missed (Mac asleep or web UI stopped?)")))
    st = chains.status()
    days = min((v["days"] for v in st.values()), default=0)
    out.append(_check("chain_days", "Option-chain history", days >= 20, "info",
                      f"{days} trading day{'s' if days != 1 else ''} saved; about 20-30 are needed before testing"))

    # daily research job
    from research import store, tests as rtests
    res = rtests.results()
    if res:
        age = (time.time() - datetime.fromisoformat(res["run_at"]).timestamp()) / 3600
        out.append(_check("retest", "Daily BTC and gold re-test", age < 36, "warn",
                           f"last run {age:.0f} h ago" + ("" if age < 36 else ": the web UI was not running at its time")))
    else:
        out.append(_check("retest", "Daily BTC and gold re-test", False, "warn", "never run"))
    ages = {k: _age_h(store.DIR / f"replay_{k}.pkl") for k in rtests.REPLAY_SNAPS}
    stale = [k for k, a in ages.items() if a is None or a > 72]
    out.append(_check("replays", "Confirmation on years of data", not stale, "warn",
                       "fresh for " + ", ".join(ages) if not stale else f"stale or missing: {', '.join(stale)} (falls back to 60 days)"))
    fresh = []
    for name, limit in (("BTCUSDT_15m", 2), ("NIFTY_15m", 5)):
        df = store.load(name)
        if df is None or (datetime.now(df.index.tz) - df.index[-1].to_pydatetime()) > timedelta(days=limit):
            fresh.append(name)
    out.append(_check("store", "Stored history up to date", not fresh, "warn",
                       "BTC, gold, ETH and NSE indices current" if not fresh else f"behind: {', '.join(fresh)}"))

    # your settings
    custom = [k for k, v in labdata.costs().items() if v["custom"]]
    out.append(_check("costs", "Your real costs", bool(custom), "warn",
                       f"set for {', '.join(custom)}" if custom else "still the default estimates: set them on the Strategy Lab page"))
    out.append(_check("autostart", "Starts at login", PLIST.exists(), "info",
                       "installed" if PLIST.exists() else 'not installed: cd ~/"Tiyaa MCP" && scripts/autostart.sh install'))
    try:
        awake = subprocess.run(["pgrep", "-f", f"caffeinate -i -w {os.getpid()}"], capture_output=True).returncode == 0
    except OSError:
        awake = False
    out.append(_check("awake", "Mac kept awake", awake, "warn",
                       "while the web UI runs (a closed lid still sleeps it)" if awake else "not kept awake: start with ./start.sh"))
    try:
        from pricealerts import watcher
        s = watcher.status()
        down = [k for k, f in s["feeds"].items() if f["stale"] or f["error"]]
        if not s["active"]:
            out.append(_check("alerts", "Price alerts (Delta)", True, "info", "no active alerts"))
        else:
            out.append(_check("alerts", "Price alerts (Delta)", s["running"] and not down, "bad",
                               f"watching {s['active']} alert(s)" if s["running"] and not down else
                               "watcher not running" if not s["running"] else f"no fresh Delta prices for {', '.join(down)}: alerts can't fire"))
    except Exception as e:
        out.append(_check("alerts", "Price alerts (Delta)", False, "warn", str(e)[:120]))
    try:
        from delta import engine as delta_engine
        st, d = delta_engine.status(), delta_engine.settings("demo")
        auto_on = sum(1 for v in d["auto"].values() if v.get("on"))
        if not st["demo"]["keys"]:
            out.append(_check("delta", "Delta trading", True, "info", "no demo API key"))
        else:
            out.append(_check("delta", "Delta trading", not d["kill"], "warn",
                              "kill switch ON (demo): no new orders" if d["kill"] else
                              f"demo key set · live locked · {auto_on} automatic"))
    except Exception as e:
        out.append(_check("delta", "Delta trading", False, "warn", str(e)[:120]))
    free = shutil.disk_usage(ROOT).free / 1e9
    out.append(_check("disk", "Disk space", free > 2, "bad", f"{free:.1f} GB free"))
    return out


def status():
    c = checks()
    worst = "bad" if any(x["level"] == "bad" for x in c) else "warn" if any(x["level"] == "warn" for x in c) else "ok"
    return {"at": int(time.time() * 1000), "overall": worst, "checks": c}
