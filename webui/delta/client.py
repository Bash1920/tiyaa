"""Signed REST client for Delta Exchange India: demo (testnet) and live.

Keys are read from backend/.env (DELTA_DEMO_API_KEY / _SECRET, DELTA_LIVE_API_KEY / _SECRET),
which the user fills in. Nothing here prints, logs or returns a key or secret.
Signature (Delta docs): HMAC-SHA256(secret, method + timestamp + path + query_string + body);
a request older than 5 seconds is rejected, so the timestamp is made just before sending.
"""
import hashlib
import hmac
import json
import time
from pathlib import Path
from urllib.parse import urlencode

import requests

ENV_FILE = Path(__file__).resolve().parents[2] / "backend" / ".env"
BASES = {"demo": "https://cdn-ind.testnet.deltaex.org", "live": "https://api.india.delta.exchange"}
LABEL = {"demo": "Demo (testnet)", "live": "Live"}
UA = "tiyaa/1.0"


class DeltaError(Exception):
    """An error Delta returned, or that the request could not be made. Never carries a key."""

    def __init__(self, msg, code=None, http=None, ambiguous=False):
        super().__init__(msg)
        self.code, self.http, self.ambiguous = code, http, ambiguous


def _env_values() -> dict:
    out = {}
    try:
        for ln in ENV_FILE.read_text().splitlines():
            ln = ln.strip()
            if ln and not ln.startswith("#") and "=" in ln:
                k, v = ln.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def has_keys(env: str) -> bool:
    e = _env_values()
    p = f"DELTA_{env.upper()}_API_"
    return bool(e.get(p + "KEY") and e.get(p + "SECRET"))


class Client:
    def __init__(self, env: str = "demo", timeout: float = 10.0):
        if env not in BASES:
            raise ValueError("env must be demo or live")
        self.env, self.base, self.timeout = env, BASES[env], timeout

    def _keys(self):
        e = _env_values()
        p = f"DELTA_{self.env.upper()}_API_"
        k, s = e.get(p + "KEY"), e.get(p + "SECRET")
        if not (k and s):
            raise DeltaError(f"No {LABEL[self.env]} API key in backend/.env ({p}KEY and {p}SECRET).", code="no_key")
        return k, s

    def request(self, method: str, path: str, query: dict | None = None, body: dict | None = None, auth: bool = True):
        method = method.upper()
        qs = ("?" + urlencode(query)) if query else ""
        payload = json.dumps(body, separators=(",", ":")) if body is not None else ""
        headers = {"User-Agent": UA, "Content-Type": "application/json", "Accept": "application/json"}
        if auth:
            k, s = self._keys()
            ts = str(int(time.time()))
            sig = hmac.new(s.encode(), (method + ts + path + qs + payload).encode(), hashlib.sha256).hexdigest()
            headers.update({"api-key": k, "timestamp": ts, "signature": sig})
        try:
            r = requests.request(method, self.base + path + qs, data=payload or None, headers=headers,
                                 timeout=self.timeout)
        except requests.Timeout as e:
            # The request may or may not have reached Delta: the caller must check, not resend.
            raise DeltaError(f"Delta did not answer in time ({e.__class__.__name__})", code="timeout",
                             ambiguous=True) from None
        except requests.RequestException as e:
            raise DeltaError(f"Delta not reachable ({e.__class__.__name__})", code="network",
                             ambiguous=method != "GET") from None
        try:
            j = r.json()
        except ValueError:
            raise DeltaError(f"Delta answered HTTP {r.status_code} without JSON", http=r.status_code,
                             ambiguous=r.status_code >= 500 and method != "GET") from None
        if r.status_code >= 400 or not j.get("success", True):
            err = j.get("error")
            code = (err.get("code") if isinstance(err, dict) else err) or f"http_{r.status_code}"
            ctx = err.get("context") if isinstance(err, dict) else None
            raise DeltaError(_explain(code, ctx, j), code=code, http=r.status_code,
                             ambiguous=r.status_code >= 500 and method != "GET")
        return j

    def get(self, path, query=None, auth=True):
        return self.request("GET", path, query=query, auth=auth)


def _explain(code, ctx, j):
    plain = {
        "ip_not_whitelisted_for_api_key": "This Mac's internet address is not whitelisted for the key. "
                                          "Add the current IP on Delta's API Keys page.",
        "InvalidApiKey": "Delta does not recognise the key (deleted, mistyped, or a key from the other account).",
        "invalid_api_key": "Delta does not recognise the key (deleted, mistyped, or a key from the other account).",
        "SignatureExpired": "The request was more than 5 seconds old: check the Mac's clock is set automatically.",
        "Signature Mismatch": "The secret does not match the key.",
        "UnauthorizedApiAccess": "The key lacks the permission for this (Trading must be ticked).",
        "insufficient_margin": "Not enough margin in the account for this order.",
    }
    msg = plain.get(code) or (j.get("message") if isinstance(j.get("message"), str) else None) or str(code)
    if ctx and code == "ip_not_whitelisted_for_api_key" and isinstance(ctx, dict) and ctx.get("client_ip"):
        msg += f" (Delta saw {ctx['client_ip']})"
    return msg
