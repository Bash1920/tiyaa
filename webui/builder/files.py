"""Save, list and delete user strategies as Strategy Lab files.

  b_<name>.py  made with the no-code builder (holds its rules as SPEC, editable again)
  u_<name>.py  uploaded Python
  p_<name>.py  converted from Pine Script
Files Tiyaa shipped (no prefix) are never overwritten or deleted here.
"""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from lab.registry import STRAT_DIR

from . import rules

HERE = Path(__file__).resolve().parent
PREFIX = {"builder": "b_", "upload": "u_", "pine": "p_"}
KIND = {v: k for k, v in PREFIX.items()}
MAX_BYTES = 200_000
CHECK_TIMEOUT_S = 90


def slug(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", (name or "").lower()).strip("_")[:40]
    if not s or not s[0].isalpha():
        s = "s_" + s
    return s


def key_for(kind: str, name: str) -> str:
    return PREFIX[kind] + slug(name)


def _own(key: str):
    if not re.fullmatch(r"[a-z][a-z0-9_]{1,60}", key or "") or key[:2] not in KIND:
        raise ValueError("only strategies you made in the builder, uploaded or converted can be changed here")
    return STRAT_DIR / f"{key}.py"


def save_spec(spec: dict) -> dict:
    spec = rules.validate(spec)
    key = key_for("builder", spec["name"])
    src = (f'"""Made with Tiyaa\'s no-code builder. Edit it in the Strategy Builder, not here."""\n'
           f"import json\n\nfrom builder import rules\n\n"
           f"SPEC = json.loads({json.dumps(json.dumps(spec))})\n"
           f"NAME = SPEC[\"name\"]\nDESCRIPTION = {json.dumps(rules.describe(spec))}\n"
           f"MARKETS = \"Delta: BTC, ETH, SOL, XRP, gold\"\nTIMEFRAME = SPEC[\"timeframe\"]\n"
           f"PARAMS = {{\"max_bars\": {spec['max_bars']}}}\n\n\n"
           f"def signals(df, p):\n    return rules.signals(df, p, SPEC)\n")
    (STRAT_DIR / f"{key}.py").write_text(src)
    return {"key": key, "spec": spec, "description": rules.describe(spec)}


def load_spec(key: str) -> dict:
    path = _own(key)
    if not key.startswith("b_") or not path.exists():
        raise ValueError("not a builder strategy")
    m = re.search(r"SPEC = json\.loads\((.+)\)\n", path.read_text())
    return json.loads(json.loads(m.group(1)))


def check_source(source: str, timeframe: str = "1h") -> dict:
    """Run checker.py on the source in a separate process with a time limit."""
    if len(source.encode()) > MAX_BYTES:
        return {"ok": False, "problems": [f"file is over {MAX_BYTES // 1000} KB"]}
    with tempfile.TemporaryDirectory() as d:
        f = Path(d) / "candidate.py"
        f.write_text(source)
        try:
            r = subprocess.run([sys.executable, str(HERE / "checker.py"), str(f), timeframe],
                               capture_output=True, text=True, timeout=CHECK_TIMEOUT_S, cwd=d)
        except subprocess.TimeoutExpired:
            return {"ok": False, "problems": [f"it took longer than {CHECK_TIMEOUT_S} s on 3000 bars"]}
    line = (r.stdout.strip().splitlines() or [""])[-1]
    try:
        return json.loads(line)
    except ValueError:
        return {"ok": False, "problems": [f"the check crashed: {(r.stderr or r.stdout)[-400:]}"]}


def save_source(kind: str, name: str, source: str, timeframe: str = "1h") -> dict:
    """Check, then save an uploaded or converted strategy. Refuses anything that fails the check."""
    if kind not in ("upload", "pine"):
        raise ValueError("kind")
    if timeframe not in rules.TIMEFRAMES:
        raise ValueError("timeframe must be 15m, 1h, 4h or 1d")
    res = check_source(source, timeframe)
    if not res.get("ok"):
        return {"saved": False, **res}
    key = key_for(kind, name or res.get("name") or "strategy")
    if "TIMEFRAME" not in source:
        source = source.rstrip() + f"\n\nTIMEFRAME = {json.dumps(timeframe)}   # added by Tiyaa on upload\n"
    if not re.search(r"^NAME\s*=", source, re.M):
        source = source.rstrip() + f"\nNAME = {json.dumps(name or key)}   # added by Tiyaa on upload\n"
    (STRAT_DIR / f"{key}.py").write_text(source)
    return {"saved": True, "key": key, **res}


def mine() -> list:
    out = []
    for f in sorted(STRAT_DIR.glob("*.py")):
        k = f.stem
        if k[:2] in KIND:
            out.append({"key": k, "kind": KIND[k[:2]], "file": str(f)})
    return out


def delete(key: str):
    path = _own(key)
    if path.exists():
        path.unlink()
    from . import markets
    markets.forget(key)
