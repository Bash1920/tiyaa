"""Tiyaa web UI (Flask).

A Python front end over the Tiyaa backend (Node, port 3000), which owns every
data feed: Groww (live NSE/BSE, when keys are in backend/.env), Upstox, Delta,
Binance and Yahoo. This app serves the pages and forwards READ-ONLY GET
requests to a short allow-list of backend endpoints, so the browser only ever
talks to one origin and there is a single data layer.

It places no orders and stores nothing. Run:

    cd ~/"Tiyaa MCP"/webui && venv/bin/python app.py      # http://localhost:5055
"""
import os
from urllib.parse import quote

import requests
from flask import Flask, Response, abort, jsonify, render_template, request

TIYAA_URL = os.environ.get("TIYAA_URL", "http://localhost:3000").rstrip("/")
PORT = int(os.environ.get("TIYAA_UI_PORT", "5055"))

# Backend endpoints the UI may read. Everything here is a GET with no side
# effects; anything else (analysis POSTs that store signals, etc.) is refused.
ALLOWED = {"insight", "fno", "quote", "market-data"}

START_HINT = 'cd ~/"Tiyaa MCP"/backend && npm start'

app = Flask(__name__)
# one line per request filled the log; errors still show
import logging  # noqa: E402
logging.getLogger("werkzeug").setLevel(logging.WARNING)


@app.get("/")
def india():
    return render_template("india.html", page="india")


@app.get("/fno")
def fno():
    return render_template("fno.html", page="fno")


@app.get("/lab")
def lab():
    return render_template("lab.html", page="lab")


@app.get("/api/costs")
def costs_get():
    """Round-trip costs used everywhere (planner, confirmation, Lab, research)."""
    return jsonify(labdata.costs())


@app.post("/api/costs")
def costs_set():
    try:
        return jsonify(labdata.save_costs(request.get_json(force=True) or {}))
    except (ValueError, TypeError) as e:
        return jsonify(error=str(e)), 400


@app.get("/api/status")
def system_status():
    """Is Tiyaa collecting what it needs? Servers, option-chain saving, daily jobs, settings."""
    import health
    return jsonify(health.status())


@app.get("/api/health")
def health():
    """Is the backend up, and is Groww signed in? Never exposes keys."""
    out = {"backend": TIYAA_URL, "backend_ok": False, "groww": None}
    try:
        out["backend_ok"] = requests.get(f"{TIYAA_URL}/health", timeout=5).ok
        g = requests.get(f"{TIYAA_URL}/api/v1/quote/status", timeout=5)
        if g.ok:
            out["groww"] = g.json()
    except requests.RequestException:
        out["hint"] = START_HINT
    return jsonify(out)


@app.get("/api/<path:sub>")
def proxy(sub):
    if sub.split("/", 1)[0] not in ALLOWED:
        abort(404)
    try:
        r = requests.get(
            f"{TIYAA_URL}/api/v1/{quote(sub, safe='/')}",
            params=request.args,
            timeout=180,   # a cold F&O snapshot can take a while
        )
    except requests.RequestException as e:
        return jsonify(
            available=False,
            error="Tiyaa backend not reachable",
            details=f"{e.__class__.__name__}. Start it with: {START_HINT}",
        ), 503
    return Response(
        r.content,
        status=r.status_code,
        content_type=r.headers.get("content-type", "application/json"),
    )


# ---------------------------------------------------------------- Strategy Lab
# Runs strategy files from lab/strategies/ on historical bars. JSON bodies only
# (a cross-site form cannot send one without a CORS preflight, which this app
# never answers), and no endpoint here writes or runs code sent by the browser:
# strategies are files the user adds to the folder.
from lab import explain, registry  # noqa: E402
from lab.data import BAR  # noqa: E402
from lab import data as labdata  # noqa: E402


def _lab_args(j):
    tf = j.get("timeframe", "1h")
    if tf not in BAR:
        raise ValueError(f"timeframe must be one of {', '.join(BAR)}")
    fee = j.get("fee_pct")
    fee = None if fee in (None, "") else float(fee) / 100
    return tf, int(j.get("bars") or 3000), fee


@app.get("/lab/api/strategies")
def lab_strategies():
    return jsonify(strategies=registry.list_strategies(),
                   folder=str(registry.STRAT_DIR), template=str(registry.STRAT_DIR / "_template.py"))


@app.get("/lab/api/template")
def lab_template():
    return Response((registry.STRAT_DIR / "_template.py").read_text(), content_type="text/plain; charset=utf-8")


@app.post("/lab/api/run")
def lab_run():
    j = request.get_json(force=False, silent=True)
    if not isinstance(j, dict):
        return jsonify(error="JSON body required"), 415
    try:
        tf, bars, fee = _lab_args(j)
        return jsonify(registry.run(j.get("strategy", ""), j.get("symbol", ""), tf, bars, j.get("params") or {}, fee))
    except Exception as e:
        return jsonify(error=str(e)), 400


@app.post("/lab/api/batch")
def lab_batch():
    """Several strategies x several symbols, one timeframe. Summary rows only."""
    j = request.get_json(force=False, silent=True)
    if not isinstance(j, dict):
        return jsonify(error="JSON body required"), 415
    try:
        tf, bars, fee = _lab_args(j)
    except Exception as e:
        return jsonify(error=str(e)), 400
    rows = []
    for key in (j.get("strategies") or [])[:12]:
        for sym in (j.get("symbols") or [])[:12]:
            try:
                r = registry.run(key, sym, tf, bars, None, fee)
                rows.append({"strategy": key, "name": r["strategy"]["name"], "symbol": sym, "fee": r["fee"],
                             "bars": r["data"]["bars"], "source": r["data"]["source"], "from": r["data"]["from"],
                             "capped": r["data"].get("capped"), "params": r["params"],
                             "all": r["all"], "first": r["first"], "recent": r["recent"],
                             "p_random_beats": r["p_random_beats"], "verdict": r["verdict"], "now": r["now"],
                             "summary": r["summary"]})
            except Exception as e:
                rows.append({"strategy": key, "symbol": sym, "error": str(e).splitlines()[0]})
    return jsonify(timeframe=tf, rows=rows)


@app.post("/lab/api/explain")
def lab_explain():
    """AI write-up of a test summary. Sends only the summary's own facts to Groq."""
    j = request.get_json(force=False, silent=True)
    if not isinstance(j, dict) or not j.get("headline"):
        return jsonify(error="JSON body with a summary required"), 415
    facts = {k: j.get(k) for k in ("strategy", "instrument", "timeframe", "headline", "where_it_stands",
                                   "findings", "next_steps", "progress")}
    try:
        return jsonify(explain.explain(facts))
    except Exception as e:
        return jsonify(error=str(e)[:300]), 502


@app.get("/lab/api/runs")
def lab_runs():
    return jsonify(registry.runs())


# ---------------------------------------------------------------- Sentiment
# Readings, lean and range for any instrument, built from backend data. Each
# request also logs a snapshot (at most every 15 min, market hours only) so the
# lean can be scored against what price did next. Read-only otherwise.
import threading  # noqa: E402
import time as _time  # noqa: E402

from research import tests as research_tests
from sentiment import trend as sentiment_trend
from sentiment import chains as sentiment_chains, confirm as sentiment_confirm, plan as sentiment_plan, service as sentiment_service, tracker  # noqa: E402

_sent_cache: dict = {}
_sent_locks: dict = {}
_sent_locks_guard = threading.Lock()


@app.get("/sentiment/api/<path:symbol>/stats")
def sentiment_stats(symbol):
    try:
        sym = symbol.strip().upper()
        return jsonify(tracker.stats(sym, _key(sym)))
    except Exception as e:
        return jsonify(error=str(e)[:300]), 502


def _snapshot(sym):
    """The sentiment snapshot for `sym`, built at most every 20 s. Raises on failure."""
    # One build per symbol at a time: the extension's panel and its toolbar badge
    # often ask together, and the second should wait for the first's answer.
    with _sent_locks_guard:
        lock = _sent_locks.setdefault(sym, threading.Lock())
    with lock:
        hit = _sent_cache.get(sym)
        if hit and _time.time() - hit[0] < 20:
            return hit[1]
        d = sentiment_service.build(sym)
        tracker.viewed(sym)
        d["logged"] = tracker.record(d)
        try:
            d["call"] = sentiment_plan.sentiment_call(d)
        except Exception as e:
            d["call"] = {"call": "hold", "why": f"No call: {e}", "plan": None}
        _sent_cache[sym] = (_time.time(), d)
    return d


def _key(sym):
    """The instrument's one name (see service.build), from the cached snapshot if possible."""
    try:
        return _snapshot(sym).get("key") or sym
    except Exception:
        return sym


def _snapshot_response(symbol, fn):
    sym = symbol.strip().upper()
    try:
        return jsonify(fn(_snapshot(sym)))
    except requests.RequestException as e:
        return jsonify(error=f"Tiyaa backend not reachable ({e.__class__.__name__}). Start it with: {START_HINT}"), 503
    except Exception as e:
        return jsonify(error=str(e)[:300]), 400


@app.get("/sentiment/api/<path:symbol>/plan")
def sentiment_plan_api(symbol):
    """Entry, stop and targets for the direction the trader chose. Logged while the market is open."""
    side = request.args.get("side", "").lower()
    if side not in ("buy", "sell"):
        return jsonify(error="side must be buy or sell"), 400

    def build(d):
        p = sentiment_plan.make(d, side)
        is_open = tracker.market_open(d)
        p["logged"] = bool(is_open and sentiment_plan.log(d, p, "user"))
        p["log_note"] = "logged" if p["logged"] else "recent" if is_open else "closed"
        p["symbol"] = d["symbol"]
        return p
    return _snapshot_response(symbol, build)


@app.get("/sentiment/api/<path:symbol>/confirm")
def sentiment_confirm_api(symbol):
    """Win rate the current plan needs vs what similar past plans achieved. Not logged."""
    side = request.args.get("side", "").lower()
    if side not in ("buy", "sell"):
        return jsonify(error="side must be buy or sell"), 400
    return _snapshot_response(symbol, lambda d: sentiment_confirm.confirm(d, sentiment_plan.make(d, side)))


@app.get("/research/api/results")
def research_results():
    """The long-history BTC and gold tests, re-run daily."""
    return jsonify(research_tests.results() or {"error": "not run yet"})


@app.get("/sentiment/api/watchlist")
def sentiment_watchlist():
    """Trend direction on each timeframe for several instruments, for a morning look."""
    syms = request.args.get("symbols")
    return jsonify(sentiment_trend.watchlist(syms.split(",") if syms else None))


@app.get("/sentiment/api/<path:symbol>/trend")
def sentiment_trend_api(symbol):
    """Direction and range on 15m, 1h, 4h, daily and weekly bars."""
    try:
        return jsonify(sentiment_trend.build(symbol))
    except Exception as e:
        return jsonify(error=str(e)[:300]), 502


@app.get("/sentiment/api/chains/status")
def sentiment_chains_status():
    """How much option-chain history has been saved for later replay."""
    return jsonify(sentiment_chains.status())


@app.get("/sentiment/api/<path:symbol>/replay")
def sentiment_replay_api(symbol):
    """The lean, each price reading and the sentiment call, replayed on the last 60 days."""
    return _snapshot_response(symbol, sentiment_confirm.lean_replay)


@app.get("/sentiment/api/<path:symbol>/plans")
def sentiment_plan_stats(symbol):
    try:
        sym = symbol.strip().upper()
        return jsonify(sentiment_plan.stats(sym, _key(sym)))
    except Exception as e:
        return jsonify(error=str(e)[:300]), 502


@app.get("/sentiment/api/<path:symbol>")
def sentiment_api(symbol):
    return _snapshot_response(symbol, lambda d: d)


# ---------------------------------------------------------------- TWS Scalping
# The trader's UT Bot indicator on 5m-1d for the open instrument, its measured
# record on past bars, and a live paper record of every signal. Read-only.
from tws import service as tws_service, tracker as tws_tracker  # noqa: E402


def _lean_now(sym):
    try:
        return _snapshot(sym).get("lean")
    except Exception:
        return None


tws_tracker.lean_for = _lean_now


@app.get("/tws/api/<path:symbol>")
def tws_api(symbol):
    sym = symbol.strip().upper()
    try:
        tf = request.args.get("tf")          # the panel asks for the chart's timeframe only
        b = tws_service.board(sym, tfs=[tf] if tf in tws_service.FRAMES else None)
    except requests.RequestException as e:
        return jsonify(error=f"Tiyaa backend not reachable ({e.__class__.__name__}). Start it with: {START_HINT}"), 503
    except Exception as e:
        return jsonify(error=str(e)[:300]), 400
    tws_tracker.viewed(sym)
    try:
        b["logged"] = tws_tracker.record(b)
    except Exception as e:
        b["logged"] = []
        b["log_error"] = str(e)[:200]
    return jsonify(b)


@app.get("/tws/api/<path:symbol>/live")
def tws_live(symbol):
    try:
        return jsonify(tws_tracker.stats(symbol.strip().upper()))
    except Exception as e:
        return jsonify(error=str(e)[:300]), 502


# ---------------------------------------------------------------- price alerts
# Tiyaa's own alerts on Delta Exchange India prices, cross-checked on Binance.
# Read-only: nothing here places an order.
from pricealerts import watcher as price_alerts  # noqa: E402


@app.get("/alerts")
def alerts_page():
    return render_template("alerts.html", page="alerts")


@app.get("/alerts/api")
def alerts_state():
    return jsonify(rules=price_alerts.rules(), fired=price_alerts.fired(int(request.args.get("limit", 50))),
                   status=price_alerts.status())


@app.get("/alerts/api/products")
def alerts_products():
    try:
        return jsonify(items=price_alerts.products())
    except requests.RequestException as e:
        return jsonify(error=f"Delta Exchange not reachable ({e.__class__.__name__})"), 503


@app.get("/alerts/api/price/<symbol>")
def alerts_price(symbol):
    sym = symbol.strip().upper()
    try:
        return jsonify(symbol=sym, price=price_alerts.delta_price(sym))
    except Exception as e:
        return jsonify(error=str(e)[:200]), 502


@app.post("/alerts/api/rules")
def alerts_add():
    j = request.get_json(silent=True) or {}
    try:
        return jsonify(price_alerts.add(j.get("symbol", ""), j.get("direction", ""), j.get("level"),
                                        j.get("repeat", False), j.get("note", "")))
    except (ValueError, TypeError) as e:
        return jsonify(error=str(e)), 400
    except requests.RequestException as e:
        return jsonify(error=f"Delta Exchange not reachable ({e.__class__.__name__})"), 503


@app.post("/alerts/api/daily")
def alerts_add_daily():
    """Previous-day high (rises) and low (falls) alerts, reset daily, for each market given."""
    syms = (request.get_json(silent=True) or {}).get("symbols") or []
    made, errors = [], {}
    for s in syms[:20]:
        try:
            made += price_alerts.add_daily(s)
        except (ValueError, requests.RequestException) as e:
            errors[str(s)] = str(e)[:200]
    return jsonify(made=made, errors=errors), (200 if made or not errors else 400)


@app.delete("/alerts/api/rules/<rid>")
def alerts_remove(rid):
    return jsonify(ok=price_alerts.remove(rid))


@app.post("/alerts/api/rules/<rid>/toggle")
def alerts_toggle(rid):
    r = price_alerts.toggle(rid)
    return (jsonify(r), 200) if r else (jsonify(error="no such alert"), 404)


@app.post("/alerts/api/notify-test")
def alerts_notify_test():
    return jsonify(ok=price_alerts.notify("Tiyaa · test", "Notifications work. Price alerts will look like this."))


@app.post("/alerts/api/fired/clear")
def alerts_clear_fired():
    price_alerts.clear_fired()
    return jsonify(ok=True)


# ---------------------------------------------------------------- Delta trading (demo now; live locked)
# Orders on the user's own Delta Exchange India account, through delta.engine's limits.
from delta import auto as delta_auto, engine as delta_engine  # noqa: E402
from delta.client import DeltaError  # noqa: E402

_LOCAL_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}


def _delta_guard():
    """Order routes answer only Tiyaa's own page: same host, same origin, JSON with Tiyaa's header.
    Another website open in the browser cannot send any of that without a CORS preflight, which is refused."""
    if request.host not in _LOCAL_HOSTS:
        return jsonify(error="wrong host"), 403
    origin = request.headers.get("Origin")
    if origin and origin.split("//", 1)[-1] not in _LOCAL_HOSTS:
        return jsonify(error="wrong origin"), 403
    if request.method != "GET" and (not request.is_json or request.headers.get("X-Tiyaa") != "1"):
        return jsonify(error="bad request"), 400
    return None


def _env(j=None):
    env = ((j or {}).get("env") or request.args.get("env") or "demo").lower()
    if env not in ("demo", "live"):
        raise ValueError("env must be demo or live")
    return env


@app.get("/delta")
def delta_page():
    return render_template("delta.html", page="delta")


@app.get("/delta/api/state")
def delta_state():
    if (bad := _delta_guard()):
        return bad
    env = _env()
    out = {"env": env, "status": delta_engine.status(), "settings": delta_engine.settings(env),
           "log": delta_engine.log(env, int(request.args.get("limit", 60))), "markets": delta_engine.MARKETS}
    try:
        out["account"] = delta_engine.account(env)
    except DeltaError as e:
        out["account_error"] = str(e)
    return jsonify(out)


@app.get("/delta/api/price/<symbol>")
def delta_price(symbol):
    if (bad := _delta_guard()):
        return bad
    from delta.client import Client
    try:
        c = Client(_env())
        sym = symbol.strip().upper()
        p = delta_engine.product(c, sym)
        return jsonify(symbol=sym, price=delta_engine.price(c, sym), tick=p["tick"], contract_value=p["contract_value"])
    except (DeltaError, KeyError, ValueError) as e:
        return jsonify(error=str(e)[:200]), 502


def _order_args(j):
    return dict(symbol=j.get("symbol", ""), side=j.get("side", ""), stop=j.get("stop"), target=j.get("target"),
                risk_usd=j.get("risk_usd"), contracts=j.get("contracts"))


@app.post("/delta/api/check")
def delta_check():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    try:
        return jsonify(delta_engine.check(_env(j), **_order_args(j)))
    except (DeltaError, ValueError, TypeError) as e:
        return jsonify(ok=False, errors=[str(e)[:300]]), 400


@app.post("/delta/api/order")
def delta_order():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    if j.get("confirm") is not True:
        return jsonify(error="confirm required"), 400
    try:
        rec = delta_engine.place(_env(j), **_order_args(j), source="manual", note=str(j.get("note", "")))
    except (ValueError, TypeError) as e:
        return jsonify(error=str(e)[:300]), 400
    return jsonify(rec), (200 if rec["status"] == "placed" else 409)


@app.post("/delta/api/close")
def delta_close():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    rec = delta_engine.close(_env(j), str(j.get("symbol", "")), reason="manual close")
    return jsonify(rec), (200 if rec["status"] in ("placed", "none") else 409)


@app.post("/delta/api/kill")
def delta_kill():
    if (bad := _delta_guard()):
        return bad
    return jsonify(delta_engine.kill(_env(request.get_json(silent=True))))


@app.post("/delta/api/resume")
def delta_resume():
    if (bad := _delta_guard()):
        return bad
    return jsonify(delta_engine.resume(_env(request.get_json(silent=True))))


@app.post("/delta/api/limits")
def delta_limits():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    try:
        return jsonify(limits=delta_engine.set_limits(_env(j), j.get("limits") or {}))
    except (ValueError, TypeError) as e:
        return jsonify(error=str(e)), 400


@app.get("/delta/api/fills")
def delta_fills():
    if (bad := _delta_guard()):
        return bad
    try:
        return jsonify(items=delta_engine.fills(_env()))
    except DeltaError as e:
        return jsonify(error=str(e)), 502


@app.get("/delta/api/auto")
def delta_auto_state():
    if (bad := _delta_guard()):
        return bad
    return jsonify(candidates=delta_auto.candidates(), auto=delta_engine.settings(_env())["auto"])


@app.post("/delta/api/auto")
def delta_auto_set():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    try:
        return jsonify(auto=delta_auto.set_auto(_env(j), str(j.get("strategy", "")), str(j.get("market", "")),
                                                bool(j.get("on")), trial=bool(j.get("trial")),
                                                mode=str(j.get("mode") or "auto")))
    except ValueError as e:
        return jsonify(error=str(e)), 400


@app.get("/delta/api/trades")
def delta_trades():
    if (bad := _delta_guard()):
        return bad
    try:
        return jsonify(delta_engine.trades(_env()))
    except DeltaError as e:
        return jsonify(error=str(e)), 502


@app.get("/delta/api/signals")
def delta_signals():
    if (bad := _delta_guard()):
        return bad
    return jsonify(items=delta_auto.signals(_env()))


@app.post("/delta/api/signals/<sid>")
def delta_signal_act(sid):
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    try:
        r = delta_auto.take_signal(_env(j), sid, place=j.get("action") == "place", risk_usd=j.get("risk_usd"))
    except ValueError as e:
        return jsonify(error=str(e)), 409
    return jsonify(r)


# ---------------------------------------------------------------- strategy builder
# Make strategies without code, upload Python, convert Pine Script; test any of them on the six markets.
from builder import files as sb_files, markets as sb_markets, pine as sb_pine, rules as sb_rules  # noqa: E402


@app.get("/builder")
def builder_page():
    return render_template("builder.html", page="builder")


@app.get("/builder/api/vocab")
def builder_vocab():
    return jsonify(timeframes=list(sb_rules.TIMEFRAMES), ops=list(sb_rules.OPS), labels=sb_rules.LABEL,
                   with_n=list(sb_rules.WITH_N), plain=list(sb_rules.PLAIN), price=list(sb_rules.PRICE),
                   markets=list(sb_markets.PAIRS))


@app.get("/builder/api/mine")
def builder_mine():
    from lab import registry
    meta = {s["key"]: s for s in registry.list_strategies()}
    out = []
    for f in sb_files.mine():
        m = meta.get(f["key"], {})
        out.append({**f, "name": m.get("name", f["key"]), "description": m.get("description", ""),
                    "error": m.get("error"), "results": sb_markets.get(f["key"])})
    return jsonify(items=out)


@app.get("/builder/api/spec/<key>")
def builder_spec(key):
    try:
        return jsonify(spec=sb_files.load_spec(key))
    except ValueError as e:
        return jsonify(error=str(e)), 404


@app.post("/builder/api/preview")
def builder_preview():
    if (bad := _delta_guard()):
        return bad
    try:
        spec = sb_rules.validate((request.get_json(silent=True) or {}).get("spec"))
        return jsonify(spec=spec, description=sb_rules.describe(spec))
    except ValueError as e:
        return jsonify(error=str(e)), 400


@app.post("/builder/api/save")
def builder_save():
    if (bad := _delta_guard()):
        return bad
    try:
        return jsonify(sb_files.save_spec((request.get_json(silent=True) or {}).get("spec")))
    except ValueError as e:
        return jsonify(error=str(e)), 400


@app.post("/builder/api/upload")
def builder_upload():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    src = str(j.get("source") or "")
    if not src.strip():
        return jsonify(error="paste or choose a Python file"), 400
    try:
        r = sb_files.save_source("upload", str(j.get("name") or ""), src, str(j.get("timeframe") or "1h"))
    except ValueError as e:
        return jsonify(error=str(e)), 400
    return jsonify(r), (200 if r.get("saved") else 422)


@app.post("/builder/api/pine")
def builder_pine():
    if (bad := _delta_guard()):
        return bad
    j = request.get_json(silent=True) or {}
    tf = str(j.get("timeframe") or "1h")
    try:
        conv = sb_pine.convert(str(j.get("source") or ""), str(j.get("name") or ""), tf)
    except ValueError as e:
        return jsonify(saved=False, problems=[str(e)]), 422
    if not j.get("save"):
        return jsonify(saved=False, converted=True, **conv)
    r = sb_files.save_source("pine", conv["name"], conv["source"], tf)
    return jsonify({**r, "warnings": conv["warnings"] + r.get("warnings", []), "ignored": conv["ignored"],
                    "source": conv["source"]}), (200 if r.get("saved") else 422)


@app.post("/builder/api/test/<key>")
def builder_test(key):
    if (bad := _delta_guard()):
        return bad
    from lab import registry
    if key not in {s["key"] for s in registry.list_strategies()}:
        return jsonify(error="no such strategy"), 404
    return jsonify(started=sb_markets.start(key))


@app.get("/builder/api/results/<key>")
def builder_results(key):
    return jsonify(sb_markets.get(key) or {})


@app.delete("/builder/api/strategy/<key>")
def builder_delete(key):
    if (bad := _delta_guard()):
        return bad
    try:
        sb_files.delete(key)
    except ValueError as e:
        return jsonify(error=str(e)), 400
    return jsonify(ok=True)


if __name__ == "__main__":
    delta_auto.start_background()
    price_alerts.start_background()
    tracker.start_background()
    sentiment_chains.start_background()
    research_tests.start_background()
    tws_tracker.start_background()
    # Local only: bound to 127.0.0.1, no debugger exposed.
    app.run(host="127.0.0.1", port=PORT, debug=False, threaded=True)
