"""Convert a Pine Script strategy (v4/v5) into a Tiyaa strategy file.

Supported: inputs (input / input.int / input.float / input.bool / input.source), plain
assignments (optionally typed), tuple assignment from ta.bb / ta.macd, expressions with
and / or / not, comparisons, arithmetic, ?:, history x[n], na / nz, the ta.* and math.*
functions in pine_rt, `if` blocks (one level) holding strategy.entry / strategy.close /
strategy.close_all / strategy.exit, and the same calls with when=.
strategy.exit(stop=..., limit=...) become the stop and target, computed on the signal bar
(strategy.position_avg_price is taken as that bar's close).
Not supported, reported with the line: var / varip and := (state carried between bars),
loops, switch, user functions, request.security, ticks-based loss= / profit=, arrays,
anything else unknown. Plots, colours, labels and alerts are ignored.
Tiyaa holds one position at a time and enters on the next bar's open (as Pine does by
default); Pine's pyramiding and reversing entries are not copied.
The generated Python is built only from known names, numbers and operators.
"""
import json
import re

TOKEN = re.compile(r"""\s*(?:(?P<num>\d+\.\d*(?:[eE][-+]?\d+)?|\.\d+|\d+(?:[eE][-+]?\d+)?)
    |(?P<str>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')
    |(?P<id>[A-Za-z_][A-Za-z0-9_\.]*)
    |(?P<op>==|!=|>=|<=|:=|=>|[-+*/%<>?:()\[\],=]))""", re.X)
SERIES = {"close": "close", "open": "open_", "high": "high", "low": "low", "volume": "volume",
          "hl2": "hl2", "hlc3": "hlc3", "ohlc4": "ohlc4", "bar_index": "rt.bar_index"}
FUNCS = {  # pine name (after dropping "ta." / "math.") -> (pine_rt method, allowed keyword names)
    "sma": ("sma", ("source", "length")), "ema": ("ema", ("source", "length")), "rma": ("rma", ("source", "length")),
    "wma": ("wma", ("source", "length")), "rsi": ("rsi", ("source", "length")), "atr": ("atr", ("length",)),
    "tr": ("tr", ()), "stdev": ("stdev", ("source", "length")), "highest": ("highest", ("source", "length")),
    "lowest": ("lowest", ("source", "length")), "change": ("change", ("source", "length")),
    "crossover": ("crossover", ()), "crossunder": ("crossunder", ()), "cross": ("cross", ()),
    "vwap": ("vwap", ("source",)), "nz": ("nz", ()), "na": ("na", ()), "abs": ("abs", ()), "max": ("max", ()),
    "min": ("min", ()), "round": ("round", ()), "sqrt": ("sqrt", ()), "log": ("log", ()),
}
TUPLE_FUNCS = {"bb": 3, "macd": 3}
IGNORED = ("plot", "plotshape", "plotchar", "plotarrow", "plotcandle", "plotbar", "hline", "fill", "bgcolor",
           "barcolor", "alertcondition", "alert", "label.", "line.", "box.", "table.", "linefill.", "indicator",
           "study", "//@version", "max_bars_back", "library", "import ")
TYPES = ("series ", "simple ", "const ", "float ", "int ", "bool ", "color ", "string ")
PREC = {"?": 1, "or": 2, "and": 3, "==": 5, "!=": 5, ">": 5, "<": 5, ">=": 5, "<=": 5,
        "+": 6, "-": 6, "*": 7, "/": 7, "%": 7}


class PineError(ValueError):
    pass


# ---------------------------------------------------------------- expressions
def _tokens(s, ln):
    out, pos = [], 0
    s = s.rstrip()
    while pos < len(s):
        m = TOKEN.match(s, pos)
        if not m or m.end() == pos:
            if s[pos:].strip() == "":
                break
            raise PineError(f"line {ln}: cannot read '{s[pos:pos + 20]}'")
        pos = m.end()
        kind = m.lastgroup
        out.append((kind, m.group(kind)))
    return out


class _P:
    def __init__(self, toks, ln):
        self.t, self.i, self.ln = toks, 0, ln

    def peek(self):
        return self.t[self.i] if self.i < len(self.t) else (None, None)

    def next(self):
        tok = self.peek()
        self.i += 1
        return tok

    def expect(self, v):
        k, x = self.next()
        if x != v:
            raise PineError(f"line {self.ln}: expected '{v}'")

    def expr(self, min_prec=0):
        left = self.unary()
        while True:
            k, v = self.peek()
            op = v if k in ("op", "id") else None
            if op not in PREC or PREC[op] < min_prec or (op == "?" and min_prec > 1):
                break
            self.next()
            if op == "?":
                a = self.expr(1)
                self.expect(":")
                b = self.expr(1)
                left = ("tern", left, a, b)
                continue
            right = self.expr(PREC[op] + 1)
            left = ("bin", op, left, right)
        return left

    def unary(self):
        k, v = self.peek()
        if v == "not":
            self.next()
            return ("not", self.expr(4))
        if v == "-" and k == "op":
            self.next()
            return ("neg", self.unary())
        if v == "+" and k == "op":
            self.next()
            return self.unary()
        return self.postfix(self.atom())

    def atom(self):
        k, v = self.next()
        if k == "num":
            return ("num", v)
        if k == "str":
            return ("str", v[1:-1])
        if v == "(":
            e = self.expr()
            self.expect(")")
            return e
        if v == "[":
            items = [self.expr()]
            while self.peek()[1] == ",":
                self.next()
                items.append(self.expr())
            self.expect("]")
            return ("list", items)
        if k == "id":
            if self.peek()[1] == "(":
                self.next()
                args, kw = [], {}
                if self.peek()[1] != ")":
                    while True:
                        if self.peek()[0] == "id" and self.i + 1 < len(self.t) and self.t[self.i + 1][1] == "=":
                            name = self.next()[1]
                            self.next()
                            kw[name] = self.expr()
                        else:
                            args.append(self.expr())
                        if self.peek()[1] == ",":
                            self.next()
                            continue
                        break
                self.expect(")")
                return ("call", v, args, kw)
            return ("id", v)
        raise PineError(f"line {self.ln}: unexpected '{v}'")

    def postfix(self, e):
        while self.peek()[1] == "[":
            self.next()
            n = self.expr()
            self.expect("]")
            e = ("ago", e, n)
        return e


def parse_expr(s, ln):
    p = _P(_tokens(s, ln), ln)
    e = p.expr()
    if p.i != len(p.t):
        raise PineError(f"line {ln}: could not read the end of '{s.strip()[:60]}'")
    return e


class Emitter:
    def __init__(self):
        self.vars, self.params, self.strparams, self.warnings = {}, {}, set(), []
        self.target = "input"          # the variable being assigned: names the parameter of an input()

    def input(self, e, ln):
        """An input(...) anywhere in an expression becomes a parameter named after the variable."""
        dv = e[2][0] if e[2] else _kw(e, "defval")
        if dv is None:
            raise PineError(f"line {ln}: input without a default value")
        if e[1] == "input.source" or (dv[0] == "id" and dv[1] in SERIES):
            if dv[0] != "id" or dv[1] not in SERIES:
                raise PineError(f"line {ln}: unsupported source input")
            return SERIES[dv[1]]
        key = self.target
        n = 2
        while key in self.params:
            key, n = f"{self.target}_{n}", n + 1
        if dv[0] == "num":
            self.params[key] = float(dv[1]) if ("." in dv[1] or e[1] == "input.float") else int(float(dv[1]))
        elif dv[0] == "neg" and dv[1][0] == "num":
            self.params[key] = -float(dv[1][1])
        elif dv[0] == "id" and dv[1] in ("true", "false"):
            self.params[key] = dv[1] == "true"
        elif dv[0] == "str":
            self.params[key] = dv[1]
            self.strparams.add(key)
            return None
        else:
            raise PineError(f"line {ln}: unsupported input default")
        return f'p["{key}"]'

    def py(self, e, ln):
        k = e[0]
        if k == "num":
            return e[1]
        if k == "str":
            raise PineError(f"line {ln}: text values are not supported in calculations")
        if k == "id":
            v = e[1]
            if v in ("true", "false"):
                return "True" if v == "true" else "False"
            if v == "na":
                return "np.nan"
            if v in SERIES:
                return SERIES[v]
            if v in self.vars:                 # a variable (maybe built from an input) wins over the raw input
                return self.vars[v]
            if v in self.params:
                if v in self.strparams:
                    raise PineError(f"line {ln}: text input '{v}' cannot be used in a calculation")
                return f'p["{v}"]'
            if v == "strategy.position_size":
                self.warnings.append(f"line {ln}: strategy.position_size is taken as 0 (Tiyaa only enters when flat)")
                return "0.0"
            if v == "strategy.position_avg_price":
                self.warnings.append(f"line {ln}: strategy.position_avg_price is taken as the signal bar's close")
                return "close"
            if v.startswith(("syminfo.", "timeframe.", "request.", "security")):
                raise PineError(f"line {ln}: {v} is not supported")
            raise PineError(f"line {ln}: unknown name '{v}'")
        if k == "ago":
            return f"rt.ago({self.py(e[1], ln)}, {self.py(e[2], ln)})"
        if k == "not":
            return f"rt.not_({self.py(e[1], ln)})"
        if k == "neg":
            return f"(-{self.py(e[1], ln)})"
        if k == "tern":
            return f"rt.iff({self.py(e[1], ln)}, {self.py(e[2], ln)}, {self.py(e[3], ln)})"
        if k == "bin":
            op, a, b = e[1], self.py(e[2], ln), self.py(e[3], ln)
            if op == "and":
                return f"rt.and_({a}, {b})"
            if op == "or":
                return f"rt.or_({a}, {b})"
            return f"({a} {op} {b})"
        if k == "call":
            return self.call(e, ln)
        if k == "list":
            raise PineError(f"line {ln}: lists are not supported here")
        raise PineError(f"line {ln}: cannot convert")

    def call(self, e, ln):
        name, args, kw = e[1], e[2], e[3]
        if name == "input" or name.startswith("input."):
            r = self.input(e, ln)
            if r is None:
                raise PineError(f"line {ln}: text inputs cannot be used in a calculation")
            return r
        base = name[3:] if name.startswith("ta.") else name[5:] if name.startswith("math.") else name
        if base in TUPLE_FUNCS:
            raise PineError(f"line {ln}: {name} returns several values: write [a, b, c] = {name}(...)")
        if base not in FUNCS:
            raise PineError(f"line {ln}: function {name}() is not supported")
        meth, kwnames = FUNCS[base]
        parts = [self.py(a, ln) for a in args]
        for kname, kv in kw.items():
            if kname not in kwnames:
                raise PineError(f"line {ln}: {name}(... {kname}=...) is not supported")
            parts.append(f"{'src' if kname == 'source' else kname}={self.py(kv, ln)}")
        if base == "tr":
            return "rt.tr()"
        return f"rt.{meth}({', '.join(parts)})"


# ---------------------------------------------------------------- statements
def _strip_comment(line):
    out, q = [], None
    i = 0
    while i < len(line):
        ch = line[i]
        if q:
            out.append(ch)
            if ch == "\\" and i + 1 < len(line):
                out.append(line[i + 1])
                i += 1
            elif ch == q:
                q = None
        elif ch in "\"'":
            q = ch
            out.append(ch)
        elif line.startswith("//", i):
            break
        else:
            out.append(ch)
        i += 1
    return "".join(out).rstrip()


def _lines(src):
    """(line number, indent, text) with comments removed and continued lines joined."""
    raw = src.replace("\t", "    ").splitlines()
    out, buf, start, ind, depth = [], "", 0, 0, 0
    for n, line in enumerate(raw, 1):
        if line.strip().startswith("//@version"):
            continue
        t = _strip_comment(line)
        if not t.strip():
            continue
        if buf:
            buf += " " + t.strip()
        else:
            buf, start, ind = t.strip(), n, len(t) - len(t.lstrip())
        depth = buf.count("(") - buf.count(")") + buf.count("[") - buf.count("]")
        if depth > 0 or re.search(r"(\b(and|or)|[-+*/,?:=<>])\s*$", buf):
            continue
        out.append((start, ind, buf))
        buf = ""
    if buf:
        out.append((start, ind, buf))
    return out


def _kw(call, name):
    return call[3].get(name)


def _strip_type(text):
    for t in TYPES:
        if text.startswith(t):
            return _strip_type(text[len(t):])
    return text


def convert(src: str, name: str = "", timeframe: str = "1h") -> dict:
    """Returns {"source": python, "name", "warnings", "ignored"}; raises PineError with the line."""
    em = Emitter()
    title, ignored, body = None, [], []
    entries = {}            # pine entry id -> 1 / -1
    conds = {1: [], -1: []}
    stops, targets, exits = {}, {}, {1: [], -1: []}
    lines = _lines(src)
    i = 0

    def direction(call, ln):
        d = call[2][1] if len(call[2]) > 1 else _kw(call, "direction") or _kw(call, "long")
        if d is None:
            raise PineError(f"line {ln}: strategy.entry needs strategy.long or strategy.short")
        v = d[1] if d[0] == "id" else None
        if v in ("strategy.long", "true"):
            return 1
        if v in ("strategy.short", "false"):
            return -1
        raise PineError(f"line {ln}: strategy.entry direction must be strategy.long or strategy.short")

    def strategy_call(text, ln, cond):
        e = parse_expr(text, ln)
        if e[0] != "call":
            raise PineError(f"line {ln}: expected a strategy.* call")
        fn = e[1]
        when = _kw(e, "when")
        c = cond
        if when is not None:
            w = em.py(when, ln)
            c = f"rt.and_({c}, {w})" if c else w
        c = c or "True"
        if fn == "strategy.entry":
            d = direction(e, ln)
            if e[2] and e[2][0][0] == "str":
                entries[e[2][0][1]] = d
            conds[d].append(c)
        elif fn in ("strategy.close", "strategy.close_all"):
            ids = [e[2][0][1]] if fn == "strategy.close" and e[2] and e[2][0][0] == "str" else None
            for d in (1, -1):
                if ids is None or any(entries.get(x) == d for x in ids):
                    exits[d].append(c)
            if fn == "strategy.close" and ids and not any(x in entries for x in ids):
                raise PineError(f"line {ln}: strategy.close('{ids[0]}') names no entry defined above it")
        elif fn == "strategy.exit":
            for bad in ("loss", "profit", "trail_points", "trail_offset", "trail_price"):
                if _kw(e, bad) is not None:
                    raise PineError(f"line {ln}: strategy.exit({bad}=...) is not supported: use stop= / limit= prices")
            frm = e[2][1][1] if len(e[2]) > 1 and e[2][1][0] == "str" else (
                _kw(e, "from_entry")[1] if _kw(e, "from_entry") is not None else None)
            dirs = [entries[frm]] if frm in entries else [1, -1]
            if frm and frm not in entries:
                raise PineError(f"line {ln}: strategy.exit from '{frm}', which is not an entry defined above it")
            for d in dirs:
                if _kw(e, "stop") is not None:
                    stops[d] = em.py(_kw(e, "stop"), ln)
                if _kw(e, "limit") is not None:
                    targets[d] = em.py(_kw(e, "limit"), ln)
            if cond:
                em.warnings.append(f"line {ln}: the condition around strategy.exit is ignored; its stop and limit "
                                   f"apply to every trade from that entry")
        elif fn in ("strategy.cancel", "strategy.cancel_all", "strategy.order"):
            raise PineError(f"line {ln}: {fn} is not supported")
        else:
            raise PineError(f"line {ln}: {fn} is not supported")

    while i < len(lines):
        ln, ind, text = lines[i]
        i += 1
        low = text.lower()
        if text.startswith("strategy(") or text.startswith("strategy ("):
            m = re.match(r'strategy\s*\(\s*(?:title\s*=\s*)?["\']([^"\']{1,80})', text)
            title = m.group(1) if m else None
            if re.search(r"pyramiding\s*=\s*[2-9]", text):
                em.warnings.append(f"line {ln}: pyramiding is ignored: Tiyaa holds one position at a time")
            continue
        if text.startswith(IGNORED) or low.startswith(IGNORED):
            ignored.append(ln)
            continue
        if ind > 0:
            raise PineError(f"line {ln}: indented line outside an if block")
        if re.match(r"(var|varip)\b", text):
            raise PineError(f"line {ln}: 'var' keeps a value between bars, which is not supported")
        if re.match(r"(for|while|switch)\b", text) or "=>" in text:
            raise PineError(f"line {ln}: loops, switch and user functions are not supported")
        if text.startswith("if ") or text.startswith("if("):
            cond = em.py(parse_expr(text[2:].strip(), ln), ln)
            while i < len(lines) and lines[i][1] > ind:
                ln2, _, t2 = lines[i]
                i += 1
                if t2.startswith(("strategy.entry", "strategy.close", "strategy.exit", "strategy.cancel", "strategy.order")):
                    strategy_call(t2, ln2, cond)
                elif t2.startswith(IGNORED):
                    ignored.append(ln2)
                elif t2.startswith("if ") or t2.startswith("else"):
                    raise PineError(f"line {ln2}: nested if / else is not supported")
                else:
                    raise PineError(f"line {ln2}: only strategy.* calls are supported inside an if block")
            if i < len(lines) and lines[i][2].startswith("else"):
                raise PineError(f"line {lines[i][0]}: else is not supported")
            continue
        if text.startswith("strategy."):
            strategy_call(text, ln, None)
            continue
        if ":=" in text:
            raise PineError(f"line {ln}: ':=' changes a value bar by bar, which is not supported")
        m = re.match(r"\[\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*\]\s*=\s*(.+)$", text)
        if m:
            names = [x.strip() for x in m.group(1).split(",")]
            e = parse_expr(m.group(2), ln)
            base = e[1][3:] if e[0] == "call" and e[1].startswith("ta.") else e[1] if e[0] == "call" else None
            if base not in TUPLE_FUNCS or len(names) != TUPLE_FUNCS[base]:
                raise PineError(f"line {ln}: [a, b, c] = ... is supported only for ta.bb and ta.macd")
            args = ", ".join(em.py(a, ln) for a in e[2])
            pys = [f"v_{n}" for n in names]
            body.append(f"    {', '.join(pys)} = rt.{base}({args})")
            for n, pyn in zip(names, pys):
                em.vars[n] = pyn
            continue
        m = re.match(r"([A-Za-z_]\w*)\s*=\s*(.+)$", _strip_type(text))
        if not m:
            raise PineError(f"line {ln}: not understood: '{text[:60]}'")
        var, rhs = m.group(1), m.group(2)
        e = parse_expr(rhs, ln)
        em.target = var
        if e[0] == "call" and (e[1] == "input" or e[1].startswith("input.")):
            r = em.input(e, ln)
            if r is not None:                       # text inputs are kept but cannot be used in calculations
                em.vars[var] = r
            continue
        if e[0] == "call" and (e[1].startswith("request.") or e[1] == "security"):
            raise PineError(f"line {ln}: {e[1]} (data from another symbol or timeframe) is not supported")
        py = em.py(e, ln)
        em.vars[var] = f"v_{var}"
        body.append(f"    v_{var} = {py}")

    if not conds[1] and not conds[-1]:
        raise PineError("no strategy.entry found: Tiyaa needs a strategy() script with entries, not an indicator")
    if not stops:
        em.warnings.append("no strategy.exit(stop=...): Tiyaa adds a stop of 2 x ATR(14), since every trade needs one")
    nm = (name or title or "Pine strategy").strip()[:60]
    long_c = " | ".join(f"rt.b({c})" for c in conds[1]) if conds[1] else "rt.false()"
    short_c = " | ".join(f"rt.b({c})" for c in conds[-1]) if conds[-1] else "rt.false()"

    def opt(d, k):
        return d.get(k, "None")

    def ex(d):
        return " | ".join(f"rt.b({c})" for c in exits[d]) if exits[d] else "None"

    params = dict(em.params)
    params["max_bars"] = 500
    pine_comment = "\n".join("# " + x for x in src.replace("\r", "").splitlines()[:400])
    code = (f'"""Converted from Pine Script by Tiyaa (builder/pine.py). The original is at the bottom.\n'
            f'Entries happen at the next bar\'s open; one position at a time."""\n'
            f"import numpy as np\n\nfrom builder import pine_rt\n\n"
            f"NAME = {json.dumps(nm)}\n"
            f"DESCRIPTION = {json.dumps('Converted from Pine Script: ' + (title or nm))}\n"
            f"MARKETS = \"Delta: BTC, ETH, SOL, XRP, gold\"\nTIMEFRAME = {json.dumps(timeframe)}\n"
            f"PARAMS = {repr(params)}\n\n\n"
            f"def signals(df, p):\n"
            f"    rt = pine_rt.Ctx(df)\n"
            f"    open_, high, low, close, volume = df['open'], df['high'], df['low'], df['close'], df['volume']\n"
            f"    hl2, hlc3, ohlc4 = (high + low) / 2, (high + low + close) / 3, (open_ + high + low + close) / 4\n"
            + ("\n".join(body) + "\n" if body else "")
            + f"    long_c = {long_c}\n    short_c = {short_c}\n"
            f"    return rt.build(long_c, short_c, stop_long={opt(stops, 1)}, tgt_long={opt(targets, 1)},\n"
            f"                    stop_short={opt(stops, -1)}, tgt_short={opt(targets, -1)},\n"
            f"                    exit_long={ex(1)}, exit_short={ex(-1)})\n\n\n"
            f"# ---- original Pine Script\n{pine_comment}\n")
    compile(code, "converted", "exec")
    return {"source": code, "name": nm, "warnings": list(dict.fromkeys(em.warnings)), "ignored": ignored, "params": params}
