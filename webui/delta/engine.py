"""Tiyaa's Delta order engine: every order, manual or automatic, goes through here.

Safety rules, checked again with a fresh price immediately before each order:
  - live is locked (LIVE_LOCKED) until the user unlocks it for a strategy that qualified
  - kill switch on -> no new orders
  - only the allowed markets; one position per market; at most max_open_positions
  - a stop-loss is required, on the right side of the price; a target, if given, too
  - loss at the stop, plus fees both ways, must fit max_risk_usd
  - size must fit max_notional_usd; leverage is set to max_leverage (capped by Delta)
  - at most max_trades_per_day orders a day; no new order once the day's loss
    reaches max_daily_loss_usd (the day starts 00:00 UTC = 05:30 IST)
  - the stop and target go to Delta with the order (a bracket), so they work even
    if this Mac is off; if Delta does not show the stop a few seconds after the fill,
    the position is closed at once
  - every order has a client_order_id; if Delta's answer is lost, Tiyaa looks the
    order up by that id instead of sending it again
Every decision, refused or placed, is written to orders.jsonl.
"""
import json
import math
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .client import BASES, LABEL, Client, DeltaError, has_keys

HERE = Path(__file__).resolve().parent
SETTINGS = HERE / "settings.json"
LOG = HERE / "orders.jsonl"
MARKETS = ["BTCUSD", "ETHUSD", "SOLUSD", "XRPUSD", "XAUTUSD", "PAXGUSD"]
DEFAULT_LIMITS = {"max_risk_usd": 10.0, "max_notional_usd": 500.0, "max_daily_loss_usd": 30.0,
                  "max_trades_per_day": 5, "max_leverage": 5, "max_open_positions": 2, "markets": list(MARKETS)}
LIMIT_BOUNDS = {"max_risk_usd": (0.5, 10000), "max_notional_usd": (10, 1_000_000), "max_daily_loss_usd": (1, 100000),
                "max_trades_per_day": (1, 100), "max_leverage": (1, 50), "max_open_positions": (1, 6)}
FEE_RATE = 0.0005 * 1.18           # Delta taker 0.05% + 18% GST, measured on demo 22 Dec 2026 (0.059%)
LIVE_LOCKED = True                 # live orders refused until this is deliberately changed for a qualified strategy
STOP_CHECK_S = 4.0

_lock = threading.RLock()           # one order decision at a time
_products: dict = {}


# ---------------------------------------------------------------- settings and log
def _load() -> dict:
    try:
        return json.loads(SETTINGS.read_text())
    except (OSError, ValueError):
        return {}


def _save(s: dict):
    tmp = SETTINGS.with_suffix(".tmp")
    tmp.write_text(json.dumps(s, indent=1))
    tmp.replace(SETTINGS)


def _envs(s: dict, env: str) -> dict:
    e = s.setdefault(env, {})
    lim = e.setdefault("limits", {})
    for k, v in DEFAULT_LIMITS.items():
        lim.setdefault(k, v if not isinstance(v, list) else list(v))
    e.setdefault("kill", False)
    e.setdefault("day", {})
    e.setdefault("auto", {})
    return e


def settings(env: str) -> dict:
    with _lock:
        s = _load()
        e = _envs(s, env)
        _save(s)
        return json.loads(json.dumps(e))


def set_limits(env: str, new: dict) -> dict:
    with _lock:
        s = _load()
        lim = _envs(s, env)["limits"]
        for k, (lo, hi) in LIMIT_BOUNDS.items():
            if k in new and new[k] not in (None, ""):
                v = float(new[k])
                if not (lo <= v <= hi) or not math.isfinite(v):
                    raise ValueError(f"{k} must be between {lo} and {hi}")
                lim[k] = int(v) if k in ("max_trades_per_day", "max_leverage", "max_open_positions") else v
        if "markets" in new:
            m = [x.strip().upper() for x in new["markets"] if x.strip().upper() in MARKETS]
            if not m:
                raise ValueError("choose at least one market")
            lim["markets"] = m
        _save(s)
        _log({"env": env, "event": "limits", "limits": lim})
        return lim


def set_kill(env: str, on: bool):
    with _lock:
        s = _load()
        _envs(s, env)["kill"] = bool(on)
        _save(s)


def _log(rec: dict):
    rec = {"t": datetime.now(timezone.utc).isoformat(timespec="seconds"), **rec}
    with _lock:
        with LOG.open("a") as f:
            f.write(json.dumps(rec, default=str) + "\n")
    return rec


def log(env: str | None = None, limit: int = 100) -> list:
    try:
        lines = LOG.read_text().splitlines()
    except OSError:
        return []
    out = []
    for ln in reversed(lines):
        try:
            r = json.loads(ln)
        except ValueError:
            continue
        if env and r.get("env") != env:
            continue
        out.append(r)
        if len(out) >= limit:
            break
    return out


def _utc_day() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def trades_today(env: str) -> int:
    d = _utc_day()
    return sum(1 for r in log(env, 2000) if r.get("event") == "order" and r.get("status") in ("placed", "unconfirmed")
               and r.get("t", "").startswith(d) and not r.get("closing"))


# ---------------------------------------------------------------- market data
def product(c: Client, sym: str) -> dict:
    key = (c.env, sym)
    p = _products.get(key)
    if not p or time.time() - p["_at"] > 3600:
        r = c.get(f"/v2/products/{sym}", auth=False)["result"]
        p = {"id": r["id"], "symbol": sym, "contract_value": float(r["contract_value"]),
             "tick": float(r["tick_size"]), "state": r.get("state"),
             "max_leverage": float(r.get("default_leverage") or 1), "_at": time.time()}
        _products[key] = p
    return p


def price(c: Client, sym: str) -> float:
    t = c.get(f"/v2/tickers/{sym}", auth=False)["result"]
    return float(t.get("close") or t["mark_price"])


def _round_tick(x: float, tick: float) -> float:
    dec = max(0, -int(math.floor(math.log10(tick)))) if tick < 1 else 0
    return round(round(x / tick) * tick, dec)


def _fmt(x: float, tick: float) -> str:
    dec = max(0, -int(math.floor(math.log10(tick)))) if tick < 1 else 0
    return f"{_round_tick(x, tick):.{dec}f}"


# ---------------------------------------------------------------- account
def account(env: str) -> dict:
    """Balance, positions, open orders and today's loss. Raises DeltaError."""
    c = Client(env)
    usd = next((b for b in c.get("/v2/wallet/balances")["result"] if b["asset_symbol"] == "USD"), {})
    pos = []
    for p in c.get("/v2/positions/margined")["result"]:
        if not float(p.get("size") or 0):
            continue
        pos.append({"symbol": p.get("product_symbol"), "product_id": p.get("product_id"), "size": int(p["size"]),
                    "entry": float(p["entry_price"]), "mark": float(p.get("mark_price") or 0),
                    "upnl": float(p.get("unrealized_pnl") or 0), "liq": p.get("liquidation_price"),
                    "margin": float(p.get("margin") or 0)})
    orders = [{"id": o["id"], "symbol": o.get("product_symbol"), "side": o["side"], "size": o["size"],
               "type": o.get("stop_order_type") or o.get("order_type"), "stop": o.get("stop_price"),
               "limit": o.get("limit_price"), "state": o["state"], "reduce_only": o.get("reduce_only"),
               "coid": o.get("client_order_id")}
              for o in c.get("/v2/orders", {"states": "open,pending"})["result"]]
    bal = float(usd.get("balance") or 0)
    equity = bal + sum(p["upnl"] for p in pos)
    with _lock:
        s = _load()
        e = _envs(s, env)
        d = _utc_day()
        if e["day"].get("date") != d:
            e["day"] = {"date": d, "start_equity": equity}
            _save(s)
        start = e["day"]["start_equity"]
    return {"env": env, "label": LABEL[env], "balance": bal, "available": float(usd.get("available_balance") or 0),
            "equity": equity, "day_start_equity": start, "day_pnl": equity - start, "positions": pos,
            "orders": orders, "trades_today": trades_today(env)}


# ---------------------------------------------------------------- checks
def check(env: str, symbol: str, side: str, stop, target=None, risk_usd=None, contracts=None,
          acct: dict | None = None, c: Client | None = None) -> dict:
    """Size the order and test it against every limit. Returns the plan with a list of problems."""
    c = c or Client(env)
    sym = (symbol or "").strip().upper()
    side = (side or "").lower()
    e = settings(env)
    lim = e["limits"]
    errs = []
    if env == "live" and LIVE_LOCKED:
        errs.append("Live trading is locked. It opens only for a strategy that passed the test and 4 weeks on demo.")
    if e["kill"]:
        errs.append("Kill switch is on: no new orders until you resume.")
    if sym not in lim["markets"]:
        errs.append(f"{sym or 'Market'} is not in your allowed markets.")
        return {"ok": False, "errors": errs}
    if side not in ("buy", "sell"):
        return {"ok": False, "errors": errs + ["Side must be buy or sell."]}
    p = product(c, sym)
    if p["state"] != "live":
        errs.append(f"{sym} is not trading on Delta right now ({p['state']}).")
    px = price(c, sym)
    s = 1 if side == "buy" else -1
    try:
        stop = float(stop)
    except (TypeError, ValueError):
        return {"ok": False, "errors": errs + ["A stop-loss price is required."]}
    stop = _round_tick(stop, p["tick"])
    if (px - stop) * s <= 0:
        errs.append(f"Stop {stop} is on the wrong side of the price {px} for a {side}.")
    tgt = None
    if target not in (None, ""):
        tgt = _round_tick(float(target), p["tick"])
        if (tgt - px) * s <= 0:
            errs.append(f"Target {tgt} is on the wrong side of the price {px} for a {side}.")
    dist = abs(px - stop)
    per_contract = dist * p["contract_value"] + 2 * FEE_RATE * px * p["contract_value"]
    if contracts not in (None, ""):
        n = int(contracts)
    else:
        r = float(risk_usd if risk_usd not in (None, "") else lim["max_risk_usd"])
        n = int(r // per_contract) if per_contract > 0 else 0
        n = min(n, int(lim["max_notional_usd"] // (p["contract_value"] * px)))   # shrink to fit the size limit
    if n < 1:
        errs.append(f"Size is 0 contracts: 1 contract risks ${per_contract:.2f} with this stop, more than allowed.")
    notional = n * p["contract_value"] * px
    risk = n * per_contract
    lev = int(min(lim["max_leverage"], p["max_leverage"]))
    margin = notional / max(lev, 1)
    if n >= 1 and risk > lim["max_risk_usd"] + 1e-9:
        errs.append(f"Loss at the stop ${risk:.2f} (fees included) is over your ${lim['max_risk_usd']:.2f} per trade.")
    if notional > lim["max_notional_usd"] + 1e-9:
        errs.append(f"Size ${notional:,.0f} is over your ${lim['max_notional_usd']:,.0f} per trade.")
    if trades_today(env) >= lim["max_trades_per_day"]:
        errs.append(f"Already {lim['max_trades_per_day']} trades today (day resets 05:30 IST).")
    if acct is None:
        acct = account(env)
    if -acct["day_pnl"] >= lim["max_daily_loss_usd"]:
        errs.append(f"Today's loss ${-acct['day_pnl']:.2f} has reached your ${lim['max_daily_loss_usd']:.2f} limit.")
    if any(x["symbol"] == sym for x in acct["positions"]):
        errs.append(f"Already in a {sym} position: one position per market.")
    if len(acct["positions"]) >= lim["max_open_positions"]:
        errs.append(f"Already {len(acct['positions'])} open position(s), your limit.")
    if margin > acct["available"]:
        errs.append(f"Margin needed ${margin:,.2f} is more than available ${acct['available']:,.2f}.")
    return {"ok": not errs, "errors": errs, "env": env, "symbol": sym, "side": side, "price": px, "stop": stop,
            "target": tgt, "contracts": n, "contract_value": p["contract_value"], "notional": round(notional, 2),
            "risk_usd": round(risk, 2), "fees_usd": round(2 * FEE_RATE * notional, 2), "leverage": lev,
            "margin": round(margin, 2), "reward_usd": round(n * p["contract_value"] * abs(tgt - px), 2) if tgt else None,
            "product_id": p["id"], "tick": p["tick"]}


# ---------------------------------------------------------------- orders
def _find(c: Client, coid: str):
    try:
        return c.get(f"/v2/orders/client_order_id/{coid}")["result"]
    except DeltaError:
        return None


def _has_stop(c: Client, pid: int, side: str) -> bool:
    close_side = "sell" if side == "buy" else "buy"
    for o in c.get("/v2/orders", {"product_ids": str(pid), "states": "open,pending"})["result"]:
        if o.get("stop_order_type") == "stop_loss_order" and o["side"] == close_side:
            return True
    return False


def place(env: str, symbol: str, side: str, stop, target=None, risk_usd=None, contracts=None,
          source: str = "manual", coid: str | None = None, note: str = "") -> dict:
    """Check, then send a market order with its stop and target attached. Returns the log record."""
    with _lock:
        c = Client(env)
        fixed_id = coid is not None
        coid = coid or f"tiyaa-{uuid.uuid4().hex[:18]}"
        base = {"env": env, "event": "order", "source": source, "coid": coid, "note": note[:200]}
        if fixed_id and _find(c, coid):                      # already sent (automatic retries use a fixed id)
            return _log({**base, "status": "duplicate", "symbol": symbol, "side": side,
                         "msg": "An order with this id is already on Delta; not sent again."})
        try:
            plan = check(env, symbol, side, stop, target, risk_usd, contracts, c=c)
        except DeltaError as e:
            return _log({**base, "status": "refused", "symbol": symbol, "side": side, "msg": str(e)})
        if not plan["ok"]:
            return _log({**base, "status": "refused", "symbol": plan.get("symbol", symbol), "side": side,
                         "msg": " ".join(plan["errors"]), "plan": {k: v for k, v in plan.items() if k != "errors"}})
        try:
            c.request("POST", f"/v2/products/{plan['product_id']}/orders/leverage",
                      body={"leverage": str(plan["leverage"])})
        except DeltaError as e:
            return _log({**base, "status": "refused", "symbol": plan["symbol"], "side": side,
                         "msg": f"Could not set leverage {plan['leverage']}x: {e}"})
        body = {"product_id": plan["product_id"], "size": plan["contracts"], "side": side,
                "order_type": "market_order", "client_order_id": coid,
                "bracket_stop_loss_price": _fmt(plan["stop"], plan["tick"]),
                "bracket_stop_trigger_method": "last_traded_price"}
        if plan["target"]:
            body["bracket_take_profit_price"] = _fmt(plan["target"], plan["tick"])
        summary = {k: plan[k] for k in ("symbol", "side", "contracts", "price", "stop", "target", "notional",
                                        "risk_usd", "leverage")}
        try:
            r = c.request("POST", "/v2/orders", body=body)["result"]
        except DeltaError as e:
            if not e.ambiguous:
                return _log({**base, **summary, "status": "rejected", "msg": f"Delta refused: {e}"})
            time.sleep(1.5)
            r = _find(c, coid)
            if not r:
                return _log({**base, **summary, "status": "unconfirmed",
                             "msg": f"{e}. Not found on Delta by its id; check Delta before trying again."})
        rec = {**base, **summary, "status": "placed", "order_id": r.get("id"), "state": r.get("state"),
               "fill": float(r["average_fill_price"]) if r.get("average_fill_price") else None}
        # the stop must be on Delta: otherwise close the position at once
        deadline = time.time() + STOP_CHECK_S
        ok = False
        while time.time() < deadline:
            try:
                if _has_stop(c, plan["product_id"], side):
                    ok = True
                    break
            except DeltaError:
                pass
            time.sleep(1.0)
        rec["stop_on_delta"] = ok
        if not ok:
            cl = close(env, plan["symbol"], reason="no stop on Delta after the fill")
            rec["msg"] = f"Delta did not show the stop-loss; position closed ({cl.get('status')})."
        return _log(rec)


def close(env: str, symbol: str, reason: str = "manual") -> dict:
    """Close one market's position at market (reduce-only). Its stop and target are cancelled by Delta."""
    with _lock:
        c = Client(env)
        sym = symbol.strip().upper()
        base = {"env": env, "event": "order", "closing": True, "symbol": sym, "source": reason}
        try:
            pos = next((p for p in account(env)["positions"] if p["symbol"] == sym), None)
            if not pos:
                return _log({**base, "status": "none", "msg": f"No {sym} position."})
            side = "sell" if pos["size"] > 0 else "buy"
            coid = f"tiyaa-x-{uuid.uuid4().hex[:16]}"
            r = c.request("POST", "/v2/orders", body={"product_id": pos["product_id"], "size": abs(pos["size"]),
                                                      "side": side, "order_type": "market_order", "reduce_only": True,
                                                      "client_order_id": coid})["result"]
            return _log({**base, "status": "placed", "side": side, "contracts": abs(pos["size"]), "coid": coid,
                         "order_id": r.get("id"), "fill": r.get("average_fill_price"),
                         "pnl_est": round(pos["upnl"], 2)})
        except DeltaError as e:
            return _log({**base, "status": "rejected", "msg": str(e)})


def kill(env: str) -> dict:
    """Stop everything: block new orders, cancel all open orders, close all positions."""
    set_kill(env, True)
    c = Client(env)
    out = {"env": env, "event": "kill"}
    for name, method, path, body in (
            ("cancel_orders", "DELETE", "/v2/orders/all", {}),
            ("close_positions", "POST", "/v2/positions/close_all",
             {"close_all_portfolio": True, "close_all_isolated": True})):
        try:
            r = c.request(method, path, body=body)
            out[name] = "done"
            if isinstance(r.get("result"), dict) and r["result"].get("skipped_products"):
                out[name] = f"done, skipped {r['result']['skipped_products']}"
        except DeltaError as e:
            out[name] = f"failed: {e}"
    try:
        a = account(env)
        out["left"] = {"positions": len(a["positions"]), "orders": len(a["orders"])}
    except DeltaError as e:
        out["left"] = f"could not check: {e}"
    return _log(out)


def resume(env: str) -> dict:
    set_kill(env, False)
    return _log({"env": env, "event": "resume"})


def fills(env: str, limit: int = 50) -> list:
    """Recent fills on Delta, each tagged with who sent its order (automatic strategy, manual, or Delta's stop/target)."""
    c = Client(env)
    src = {}
    for r in log(env, 3000):
        if r.get("event") == "order" and r.get("order_id"):
            src[str(r["order_id"])] = r.get("source") or ""
    out = []
    for f in c.get("/v2/fills", {"page_size": min(limit, 100)})["result"]:
        oid = str(f.get("order_id"))
        out.append({"t": f.get("created_at"), "symbol": (f.get("product") or {}).get("symbol") or f.get("product_symbol"),
                    "side": f.get("side"), "size": float(f.get("size") or 0), "price": float(f.get("price") or 0),
                    "fee": float(f.get("commission") or 0), "order_id": oid,
                    "source": src.get(oid) or "stop / target on Delta or outside Tiyaa"})
    return out


def _all_fills(c: Client, max_pages: int = 10) -> list:
    rows, after = [], None
    for _ in range(max_pages):
        q = {"page_size": 100}
        if after:
            q["after"] = after
        j = c.get("/v2/fills", q)
        rows += j.get("result") or []
        after = (j.get("meta") or {}).get("after")
        if not after:
            break
    return rows


def trades(env: str) -> dict:
    """Round trips rebuilt from Delta's fills (oldest first): a trade runs from flat back to flat.
    Each is credited to whoever sent its opening order (a strategy, a manual order, or an alert)."""
    c = Client(env)
    src = {}
    for r in log(env, 5000):
        if r.get("event") == "order" and r.get("order_id"):
            src[str(r["order_id"])] = r.get("source") or ""
    fills = sorted(_all_fills(c), key=lambda f: f.get("created_at") or "")
    open_ = {}
    done = []
    for f in fills:
        prod = f.get("product") or {}
        sym = prod.get("symbol") or f.get("product_symbol")
        cv = float(prod.get("contract_value") or (_products.get((env, sym)) or {}).get("contract_value") or 0)
        if not cv:
            try:
                cv = product(c, sym)["contract_value"]
            except DeltaError:
                continue
        size = int(float(f.get("size") or 0))
        sgn = 1 if f.get("side") == "buy" else -1
        px = float(f.get("price") or 0)
        t = open_.get(sym)
        if t is None:
            t = open_[sym] = {"symbol": sym, "side": "long" if sgn > 0 else "short", "opened": f.get("created_at"),
                              "source": src.get(str(f.get("order_id"))) or "outside Tiyaa", "pos": 0, "cash": 0.0,
                              "fees": 0.0, "qty": 0, "entry_cost": 0.0, "exit_by": None}
        if sgn * (1 if t["side"] == "long" else -1) > 0:
            t["qty"] += size
            t["entry_cost"] += px * size
        else:
            t["exit_by"] = src.get(str(f.get("order_id"))) or "stop / target or kill switch, on Delta"
            t["exit_px"] = px
        t["pos"] += sgn * size
        t["cash"] -= sgn * px * size * cv
        t["fees"] += float(f.get("commission") or 0)
        if t["pos"] == 0:
            pnl = t["cash"] - t["fees"]
            done.append({"symbol": sym, "side": t["side"], "opened": t["opened"], "closed": f.get("created_at"),
                         "contracts": t["qty"], "entry": round(t["entry_cost"] / max(t["qty"], 1), 6),
                         "exit": t.get("exit_px"), "pnl": round(pnl, 4), "fees": round(t["fees"], 4),
                         "source": t["source"], "exit_by": t["exit_by"]})
            del open_[sym]
    by = {}
    for t in done:
        k = t["source"].replace(" (trial)", "") or "unknown"
        b = by.setdefault(k, {"source": k, "trades": 0, "wins": 0, "pnl": 0.0, "fees": 0.0, "markets": {}})
        b["trades"] += 1
        b["wins"] += t["pnl"] > 0
        b["pnl"] = round(b["pnl"] + t["pnl"], 4)
        b["fees"] = round(b["fees"] + t["fees"], 4)
        m = b["markets"].setdefault(t["symbol"], {"trades": 0, "pnl": 0.0})
        m["trades"] += 1
        m["pnl"] = round(m["pnl"] + t["pnl"], 4)
    return {"trades": list(reversed(done)), "by_source": sorted(by.values(), key=lambda x: -x["trades"]),
            "open": [{"symbol": t["symbol"], "side": t["side"], "opened": t["opened"], "source": t["source"]}
                     for t in open_.values()]}


def status() -> dict:
    return {env: {"label": LABEL[env], "keys": has_keys(env), "locked": env == "live" and LIVE_LOCKED,
                  "base": BASES[env]} for env in BASES}
