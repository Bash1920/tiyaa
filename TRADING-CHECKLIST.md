# Instrument / timeframe / engine — measured checklist

> **The rules engine was REMOVED on 8 Aug 2026.** The table below is what it
> measured before deletion: 18 instrument x timeframe pairs, ~13,500 signals,
> not one positive after cost. It is kept as the evidence for that decision and
> because the COST column still governs every engine — fees are a property of
> the instrument and timeframe, not of the strategy.
>
> **All four engines are live as of 8 Aug 2026.** Default is **ICT 2022**;
> **CRT + TBS**, **rules** and **AI** are selectable. Nothing about their
> measured records changed when they were restored:
>
> | engine | best measured net | win rate | notes |
> |---|---|---|---|
> | **CRT + TBS** | **+0.095R** (4h/1D, OOS +0.243R) | ~44% | best result in this project |
> | ICT 2022 | −0.252R (4h, OOS +0.071R) | 39–44% | most selective; default |
> | rules | none positive | ~22% | baseline only, not recommended |
> | AI | unmeasured | — | zero resolved signals |
>
> Sections below give the full tables per engine. See the ICT section at the
> end of this file for its measurement, and the CRT section for what it scored
> before removal — CRT's best configuration (+0.095R) still beats ICT's best
> (−0.252R), and both are recoverable from git.


Rules engine, 1000 bars per pair, stop 1×ATR / target 2×ATR, 8 bars to resolve,
0.10% round-trip fee. **NET** = after fees; gross is not tradeable.

Measured 5 Aug 2026. The rules-engine harness that produced it (`matrix.py`) was deleted with the
engine; `backend/test/crt_backtest.py` is the live equivalent — these are not permanent facts.

---

## The measurement

| timeframe | instrument | n | win | gross | **NET** | cost/trade |
|---|---|---|---|---|---|---|
| 15m | BTC-USD | 728 | 20.6% | −0.168 | **−0.730** | 0.497R |
| 15m | ETH-USD | 749 | 20.2% | −0.119 | **−0.487** | 0.342R |
| 15m | SOL-USD | 749 | 18.7% | −0.188 | **−0.557** | 0.347R |
| 15m | **XAUUSD** | 730 | 20.5% | −0.162 | **−2.043** | **0.813R** |
| 15m | BNB-USD | 738 | 23.4% | −0.070 | **−0.575** | 0.511R |
| 15m | XRP-USD | 756 | 20.9% | −0.159 | **−0.589** | 0.413R |
| 1h | BTC-USD | 746 | 23.6% | −0.062 | **−0.280** | 0.197R |
| 1h | **ETH-USD** | 781 | 28.7% | +0.122 | **−0.033** | 0.144R |
| 1h | SOL-USD | 729 | 20.2% | −0.148 | **−0.292** | 0.137R |
| 1h | XAUUSD | 763 | 23.2% | −0.014 | **−0.585** | 0.356R |
| 1h | BNB-USD | 762 | 21.9% | −0.110 | **−0.335** | 0.213R |
| 1h | XRP-USD | 753 | 17.5% | −0.222 | **−0.389** | 0.154R |
| 4h | BTC-USD | 743 | 18.8% | −0.184 | **−0.268** | 0.083R |
| 4h | ETH-USD | 743 | 22.5% | −0.097 | **−0.160** | 0.062R |
| 4h | SOL-USD | 765 | 22.1% | −0.099 | **−0.157** | 0.057R |
| 4h | **XAUUSD** | 758 | 25.7% | +0.028 | **−0.124** | 0.148R |
| 4h | BNB-USD | 773 | 21.2% | −0.101 | **−0.190** | 0.087R |
| 4h | XRP-USD | 754 | 19.0% | −0.162 | **−0.230** | 0.066R |

**Not one pair is positive after cost.** Most confidence intervals exclude zero,
so this is not a small-sample artifact.

---

## The checklist

### 1. Hard avoids — the data is unambiguous

- [ ] **Never trade gold (XAUUSD) below 4h.** At 15m it costs **0.813R per
      trade** and returns **−2.043R**. PAXG's bars are too small relative to a
      fixed percentage fee. This is the single worst cell in the table by a
      factor of three.
- [ ] **Drop 15m entirely.** Every instrument lands between −0.487R and
      −2.043R. The best 15m instrument is worse than the worst 1h instrument.
- [ ] **Never judge a timeframe on gross.** 15m BTC gross is −0.168R, which
      looks survivable. Net is −0.730R. The whole difference is fees.

### 2. If you trade 1h

- [ ] **ETH-USD only** — it is the sole 1h pair anywhere near zero
      (−0.033R, CI [−0.122, +0.055], i.e. indistinguishable from breakeven).
- [ ] Skip BTC (−0.280R), SOL (−0.292R), BNB (−0.335R), XRP (−0.389R).
- [ ] Skip gold at 1h (−0.585R) — still too expensive.

### 3. If you trade 4h — the least-bad row

- [ ] XAUUSD −0.124R, SOL −0.157R, ETH −0.160R are the closest to zero
      of the entire table.
- [ ] Costs collapse here: 0.057R–0.148R versus 0.34R–0.81R at 15m.

### 4. Engine

- [ ] **Use CRT + TBS** — the default, and the only engine with a positive
      measured configuration (4h entries / 1D range, +0.095R net, +0.243R
      out-of-sample). It wins ~44% of the time against the deleted rules
      engine's ~22%.
- [ ] **Expect HOLD most of the time.** CRT only fires when a range was swept
      and the body closed back inside. Silence is the strategy working, not a
      fault — an engine that always has an opinion is how the rules engine
      generated 13,500 losing signals.
- [ ] Use the AI engine as a **second opinion**, not the decision. Its value is
      the readable explanation, not better accuracy — it has **zero resolved
      signals** and its confidence numbers are calibrated to nothing.
- [ ] When the two disagree, that is a prompt to look at the chart yourself, not
      to follow the more confident one.

### 5. Before risking money

- [ ] No configuration in this table is profitable. Paper trade.
- [ ] Require **200+ resolved signals** with a net CI clearing zero before
      funding anything.
- [ ] Check your ACTUAL fee. Everything here assumes 0.10% round trip
      (taker). Maker fills roughly halve the cost column and would move 4h
      XAUUSD, 4h SOL and 1h ETH close to breakeven — still not positive.

---

## What would actually change the answer

Cost is the binding constraint, not signal quality. Two levers:

1. **Lower fees.** Cost in R = `fee% ÷ ATR%`. Halving the fee halves every
   number in the cost column.
2. **Bigger bars.** ATR grows with the timeframe while the fee stays fixed —
   the reason 4h costs a fifth of what 15m costs.

Improving the entry rules is the *third* lever, and the smallest: six candidate
improvements were measured and rejected on walk-forward splits before this table
was built.

---

## CRT + TBS — win rate vs intraday suitability (8 Aug 2026)

Win rate and NET conflict with each other here, and both conflict with "intraday".

| pairing | instrument | n | win% | win excl. expired | NET | median time to resolve |
|---|---|---|---|---|---|---|
| 15m / 1h | BTC | 79 | 31.6% | 32.5% | −1.052R | **1.8 h** |
| 15m / 1h | ETH | 77 | 42.9% | 45.2% | −0.515R | **1.5 h** |
| 15m / 1h | XAUUSD | 70 | 47.1% | 51.6% | −1.033R | **1.8 h** |
| 1h / 4h | BTC | 63 | 46.0% | 46.8% | −0.239R | 7.0 h |
| 1h / 4h | ETH | 80 | 46.2% | 46.8% | −0.250R | 7.0 h |
| 1h / 4h | XAUUSD | 64 | 35.9% | 37.7% | −0.840R | 7.0 h |
| 4h / 1D | BTC | 44 | 43.2% | 46.3% | **+0.049R** | 38 h |
| 4h / 1D | ETH | 54 | 42.6% | 44.2% | **+0.137R** | 40 h |
| 4h / 1D | **XAUUSD** | 34 | **50.0%** | **63.0%** | **+0.327R** | **74 h** |

**The only profitable pairing is not intraday.** 4h/1D takes 38–74 hours to
resolve — one and a half to three days. It is a swing strategy.

**The only genuinely intraday pairing (15m/1h, ~1.5–1.8 h) is the worst by NET**,
because the fee toll at 15m is 0.34–0.81R per trade.

### NIFTY 50 — now measurable (8 Aug 2026)

The earlier "cannot be assessed" was OUR bug, not a Yahoo limit. `RANGE_FOR_INTERVAL`
requested `5d` for 15m and `1mo` for 1h; Yahoo serves `60d` and `2y`. Fixed, and
NIFTY went from 162 bars / 30 days to 1000 bars / 214 days at 1h.

NSE trades 09:15–15:30 IST — a 6.25 h session. Anything resolving faster than
that closes same-day.

| pairing | n | win% | NET | resolves in | across session gap |
|---|---|---|---|---|---|
| 15m / 1h | 83 | 48.2% | −0.753R | 1.5 h | 0 |
| 15m / 4h | 25 | 44.0% | −0.513R | 2.5 h | 0 |
| **30m / 1h** | **120** | **52.5%** | −0.476R | 1.5 h | 1 |
| **30m / 4h** | 30 | **56.7%** | **−0.054R** | 3.0 h | 1 |
| 1h / 4h | 89 | 44.9% | −0.256R | 4.0 h | 2 |
| 1h / 1D | 25 | 36.0% | −0.492R | 8.0 h | **12** |

**NIFTY has the best win rates of any instrument** — 52.5% on the largest sample
(n=120) and 56.7% at 30m/4h. It also resolves fastest: 1.5–4 h, comfortably
inside a session, against 7 h for the same pairing on crypto.

**And it is still negative after cost.** The closest to breakeven is 30m/4h at
−0.054R, on n=30 with a CI spanning [−0.611, +0.503] — too wide to mean anything.

**Avoid 1h / 1D on NIFTY.** 12 of its 25 setups formed across an overnight
session gap, where the "sweep" is the opening gap rather than a liquidity grab.
It is the worst NIFTY row (36.0%, −0.492R) and the model's assumption does not
hold there.


---

## ICT 2022 model (8 Aug 2026) — replaces CRT + TBS

Sequence: **liquidity sweep → displacement/MSS (≥1.2×ATR) → FVG entry → opposing
liquidity pool**. Structural levels; R:R varies per setup.

Backtested with **pending-order semantics** — the setup places a limit order at
the FVG, and only counts as a trade if price actually returns to fill it.
Assuming a market fill at the FVG the moment the setup forms would count trades
that never happened.

| timeframe | fills | win% | NET | out-of-sample |
|---|---|---|---|---|
| 15m | 62 | 43.5% | −0.708R | −0.537R |
| 1h | 57 | 35.1% | −0.423R | −0.109R |
| **4h** | 46 | 39.1% | **−0.252R** | **+0.071R** |

**Only 35–59% of detected setups ever fill**, and voids outnumber expiries ~5:1
— price usually reaches the stop or target *before* returning to the entry.
That is a property of the model, not a data problem.

### Session results — the surprise

| session (UTC) | n | win% | NET |
|---|---|---|---|
| asian (00–06) | 52 | 36.5% | −0.598R |
| london_kz (06–09) | 27 | 40.7% | −0.279R |
| **london (09–11)** | 15 | **66.7%** | **+0.169R** |
| **ny_kz (11–14)** | 17 | **17.6%** | **−1.138R** |
| newyork (14–21) | 45 | 42.2% | −0.353R |

**The New York killzone — ICT's most famous window — is the worst session
measured here** (17.6% win, −1.138R). The best is 09–11 UTC, which is not a
classic killzone at all.

Both n=15–17. Neither is conclusive, and this is exactly why sessions are
TAGGED rather than filtered: a hard NY-killzone filter would have concentrated
into the worst-measured window.

### ICT vs CRT

CRT was more productive (70–120 setups per pairing vs ICT's 19–56) and its best
configuration measured **+0.095R** against ICT's best of **−0.252R** (4h,
OOS +0.071R). ICT is more selective and, on this data, not better. CRT is
recoverable from git if you want it back.
