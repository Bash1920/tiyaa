"""Runtime for strategies converted from Pine Script: Pine's built-ins on pandas Series.

Matches Pine's definitions where they are documented: ta.rma is Wilder's average
(alpha = 1/length), ta.rsi and ta.atr use it, ta.stdev is the population deviation,
ta.vwap restarts each day (UTC here; TradingView uses the exchange session).
"""
import numpy as np
import pandas as pd

DEFAULT_STOP_ATR = 2.0


class Ctx:
    def __init__(self, df: pd.DataFrame):
        self.df = df
        self.idx = df.index
        self.bar_index = pd.Series(np.arange(len(df), dtype=float), index=df.index)

    # ---- helpers
    def s(self, x):
        if isinstance(x, pd.Series):
            return x
        return pd.Series(x, index=self.idx, dtype=float if not isinstance(x, (bool, np.bool_)) else bool)

    def false(self):
        return pd.Series(False, index=self.idx)

    def b(self, x):
        x = self.s(x)
        return x.fillna(False).astype(bool) if x.dtype != bool else x

    def and_(self, a, b):
        return self.b(a) & self.b(b)

    def or_(self, a, b):
        return self.b(a) | self.b(b)

    def not_(self, a):
        return ~self.b(a)

    def iff(self, c, a, b):
        c = self.b(c)
        return pd.Series(np.where(c, self.s(a), self.s(b)), index=self.idx)

    def ago(self, x, n):
        return self.s(x).shift(int(n))

    def nz(self, x, y=0.0):
        return self.s(x).fillna(y)

    def na(self, x):
        return self.s(x).isna()

    # ---- ta.*
    def sma(self, src, length):
        return self.s(src).rolling(int(length)).mean()

    def ema(self, src, length):
        return self.s(src).ewm(span=int(length), adjust=False).mean()

    def rma(self, src, length):
        return self.s(src).ewm(alpha=1.0 / int(length), adjust=False).mean()

    def wma(self, src, length):
        n = int(length)
        w = np.arange(1, n + 1, dtype=float)
        return self.s(src).rolling(n).apply(lambda x: float(np.dot(x, w) / w.sum()), raw=True)

    def rsi(self, src, length):
        d = self.s(src).diff()
        up, dn = self.rma(d.clip(lower=0), length), self.rma((-d).clip(lower=0), length)
        return 100 - 100 / (1 + up / dn.replace(0, np.nan))

    def tr(self):
        h, l, c = self.df["high"], self.df["low"], self.df["close"]
        return pd.concat([h - l, (h - c.shift(1)).abs(), (l - c.shift(1)).abs()], axis=1).max(axis=1)

    def atr(self, length):
        return self.rma(self.tr(), length)

    def stdev(self, src, length):
        return self.s(src).rolling(int(length)).std(ddof=0)

    def highest(self, src, length=None):
        if length is None:
            src, length = self.df["high"], src
        return self.s(src).rolling(int(length)).max()

    def lowest(self, src, length=None):
        if length is None:
            src, length = self.df["low"], src
        return self.s(src).rolling(int(length)).min()

    def change(self, src, length=1):
        return self.s(src).diff(int(length))

    def crossover(self, a, b):
        a, b = self.s(a), self.s(b)
        return ((a > b) & (a.shift(1) <= b.shift(1))).fillna(False)

    def crossunder(self, a, b):
        a, b = self.s(a), self.s(b)
        return ((a < b) & (a.shift(1) >= b.shift(1))).fillna(False)

    def cross(self, a, b):
        return self.crossover(a, b) | self.crossunder(a, b)

    def bb(self, src, length, mult):
        basis = self.sma(src, length)
        dev = float(mult) * self.stdev(src, length)
        return basis, basis + dev, basis - dev

    def macd(self, src, fast, slow, signal):
        m = self.ema(src, fast) - self.ema(src, slow)
        sg = self.ema(m, signal)
        return m, sg, m - sg

    def vwap(self, src):
        day = self.idx.normalize()
        v = self.df["volume"]
        return (self.s(src) * v).groupby(day).cumsum() / v.groupby(day).cumsum()

    # ---- math.*
    def abs(self, x):
        return self.s(x).abs()

    def max(self, *xs):
        return pd.concat([self.s(x) for x in xs], axis=1).max(axis=1)

    def min(self, *xs):
        return pd.concat([self.s(x) for x in xs], axis=1).min(axis=1)

    def round(self, x, d=0):
        return self.s(x).round(int(d))

    def sqrt(self, x):
        return np.sqrt(self.s(x))

    def log(self, x):
        return np.log(self.s(x))

    # ---- result
    def build(self, long_c, short_c, stop_long=None, tgt_long=None, stop_short=None, tgt_short=None,
              exit_long=None, exit_short=None):
        close = self.df["close"]
        lc, sc = self.b(long_c), self.b(short_c) & ~self.b(long_c)
        side = np.where(lc, 1, np.where(sc, -1, 0))
        dflt = DEFAULT_STOP_ATR * self.atr(14)
        sl = self.s(stop_long) if stop_long is not None else close - dflt
        ss = self.s(stop_short) if stop_short is not None else close + dflt
        out = pd.DataFrame(index=self.idx)
        out["side"] = side
        out["stop"] = np.where(side > 0, sl, np.where(side < 0, ss, np.nan))
        tl = self.s(tgt_long) if tgt_long is not None else pd.Series(np.nan, index=self.idx)
        ts = self.s(tgt_short) if tgt_short is not None else pd.Series(np.nan, index=self.idx)
        out["target"] = np.where(side > 0, tl, np.where(side < 0, ts, np.nan))
        ex = self.false()
        if exit_long is not None:
            ex |= self.b(exit_long)
        if exit_short is not None:
            ex |= self.b(exit_short)
        out["exit"] = ex
        return out
