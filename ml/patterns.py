"""Support/resistance levels from swing highs and lows (pure pandas)."""
import numpy as np
import pandas as pd

def find_support_resistance(df: pd.DataFrame, window: int = 10, max_levels: int = 4) -> list:
    """Local-extrema pivot levels, deduplicated by proximity, nearest-to-price first."""
    levels = []
    highs = df["high"].to_numpy()
    lows = df["low"].to_numpy()
    n = len(df)
    last_close = float(df["close"].iloc[-1])

    for i in range(window, n - window):
        seg_h = highs[i - window : i + window + 1]
        if highs[i] == seg_h.max():
            levels.append({"type": "resistance", "price": float(highs[i]), "index": int(i)})
        seg_l = lows[i - window : i + window + 1]
        if lows[i] == seg_l.min():
            levels.append({"type": "support", "price": float(lows[i]), "index": int(i)})

    # Deduplicate levels within 0.3% of each other, keep the most recent
    levels.sort(key=lambda l: l["index"], reverse=True)
    deduped = []
    for lv in levels:
        if all(abs(lv["price"] - d["price"]) / max(last_close, 1e-9) > 0.003 for d in deduped):
            deduped.append(lv)

    deduped.sort(key=lambda l: abs(l["price"] - last_close))
    return deduped[:max_levels]
