# Instrument / timeframe / engine — measured checklist

> **8 Dec 2026: CRT + TBS was REMOVED and SMC is the default engine.** SMC is
> smart money concepts as fixed rules (higher-timeframe structure bias, liquidity
> sweep, structure shift with a 1 x ATR candle, order block or FVG in discount,
> engulfing / hammer confirmation, stop beyond the sweep, target the move's high,
> R:R >= 1.5; see ml/smc_signal.py). Measured with the Strategy Lab backtester at
> 0.10% round trip, 30 bars to resolve, pooled over BTC ETH SOL BNB XRP GOLD
> EURUSD GBPUSD (NIFTY gave no trades in the 1000 bars available):
>
> | timeframe | trades | win rate | net per trade | 95% range | recent 30% |
> |---|---|---|---|---|---|
> | 15m (since May 2026) | 106 | 41% | −0.133R | −0.48 … +0.22 | −0.231R |
> | 1h (since Aug 2024) | 108 | 27% | −0.346R | −0.65 … −0.03 | −0.160R |
> | 4h (since Jun 2021) | 57 | 32% | −0.294R | −0.61 … +0.03 | −0.041R |
> | 1d (since 2018) | 8 | 25% | −0.151R | too few | — |
>
> No timeframe is positive. It trades rarely (about one setup per 1,000 bars per
> instrument), so no single instrument reached 30 trades. The text below this
> note is the earlier history and mentions engines that no longer exist.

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

---

## Confluence engine (9 Aug 2026) — added and measured

Seven weighted modules (RSI · EMA · Bollinger · MACD · market structure · entry
candle · Fibonacci 70–78%) behind four hard gates. Same family as `rules`;
the difference is the gating, not the voting.

Harness: `ml/measure.py` (rebuild of the deleted `matrix.py`). 5 crypto pairs ×
15m/1h, 1000 bars each, engine's own entry/stop/target, entry at next-bar open,
24 bars to resolve, 0.10% round trip. All engines saw identical bars.

| engine | n | win% | gross R | fee R | **NET R** | 95% CI on net |
|---|---|---|---|---|---|---|
| confluence (Fib gate on) | 16 | 25.0% | −0.344 | 0.224 | **−0.567** | −1.141 … +0.007 — sample too small |
| **confluence (Fib as vote)** | 334 | 40.4% | +0.028 | 0.140 | **−0.112** | −0.232 … +0.009 — crosses zero |
| ICT 2022 | 807 | 48.7% | +0.070 | 0.265 | **−0.195** | −0.276 … −0.113 — **reliably negative** |
| CRT + TBS | 2643 | 38.3% | −0.034 | 0.480 | **−0.514** | −0.569 … −0.459 — **reliably negative** |

### What it says

1. **As specified, it is unmeasurable, not bad.** The 70–78% Fib veto fires 16
   times in 10,000 bars. That is one signal per 625 bars. No conclusion is
   available at n=16 and none should be drawn.

2. **With Fib demoted to a vote it is the best net here — because of fees, not
   direction.** ICT picks direction better (48.7% vs 40.4% win, +0.070R gross vs
   +0.028R). It still loses more, because it pays 0.265R per trade in fees
   against Confluence's 0.140R. Fee in R = fee% ÷ stop%, so ICT's tighter
   structural stops are taxed nearly twice as hard. The entire margin is the
   toll, again.

3. **It is the only engine whose CI crosses zero.** ICT and CRT are now
   *reliably* negative on this sample. "Indistinguishable from break-even" is
   the best result in this table, and it is not a good result.

4. **Nothing here is tradeable.** No engine clears zero. The checklist bar —
   200+ resolved signals with a net CI clearing zero — is unmet by all four.

5. Half of the Confluence trades still expire unresolved at 24 bars. It is a
   slower strategy than the hold window flatters, and expiry scores at whatever
   the close happened to be, which adds noise in both directions.

### If you use it

Set `fib_require: false` — Fib still contributes to the score, it just stops
vetoing. That is the configuration that measured above; the gated one has no
measured record. Reproduce with:

```
python3 ml/measure.py --engines confluence,confluence-nofib,ict,crt --timeframes 15m,1h --hold 24
```

### ICT + Confluence ensembles (9 Aug 2026) — the filter does not help

ICT supplies the setup and structural levels; Confluence vetoes. Same 5 pairs ×
15m/1h, 1000 bars, hold 24, 0.10% round trip.

| engine | n | win% | gross R | fee R | **NET R** | vetoed |
|---|---|---|---|---|---|---|
| ICT alone | 807 | 48.7% | +0.070 | 0.265 | **−0.195** | — |
| ICT + Confluence score ≥ 0 | 456 | 46.3% | −0.011 | 0.260 | **−0.271** | 43% |
| ICT + score ≥ 20 | 327 | **50.5%** | +0.045 | 0.249 | **−0.204** | 59% |
| ICT + score ≥ 40 | 252 | 48.4% | +0.041 | 0.256 | **−0.214** | 69% |
| ICT + structure agrees | 320 | 50.9% | +0.078 | 0.245 | **−0.167** | 60% |
| ICT + Fib zone armed | 10 | 60.0% | +0.195 | 0.324 | −0.129 | 99% — n too small |
| Confluence alone (Fib as vote) | 334 | 40.4% | +0.028 | 0.140 | **−0.112** | — |

**The Confluence score filter destroys value.** Every score-vetoed variant is
worse than plain ICT. The loosest veto is the worst (−0.271 vs −0.195): the
trades it threw away were, on average, better than the ones it kept.

**Win rate went up while net went down.** `score ≥ 20` posts the best win rate
of any ICT variant (50.5% vs 48.7%) and a worse net. Win rate is not the
objective and optimising it actively misleads here.

**Only market structure helped, and only slightly.** −0.167 vs −0.195. The
simplest of the seven modules beat the full weighted score — which suggests the
other six are adding noise to the vote, not information.

**Fee per trade barely moved** (0.245–0.265R across every ICT variant) because
filtering does not change stop width. That is the finding that matters: **you
cannot filter your way out of a fee problem.** Selection changes which trades
you take; it does not change what each one costs.

### What is left to try

Nothing in signal selection. Cost in R = fee% ÷ stop%, so only two levers move
it, and both are already in "What would actually change the answer" above:

1. **Bigger bars.** 4h/1d stops are multiples wider; the fee is fixed. This is
   the untested cell for Confluence and the one most likely to matter.
2. **Lower fees.** Maker-only or a cheaper venue halves every number in the
   fee column directly.

### 4h / 1d (9 Aug 2026) — the fee mechanism, confirmed

Same 5 crypto pairs, 1000 bars, hold 12, 0.10% round trip. Compare the fee
column against the 15m/1h table above; that is the whole story.

| engine | n | win% | gross R | **fee R** | **NET R** | 95% CI |
|---|---|---|---|---|---|---|
| ICT 2022 | 1019 | 51.3% | +0.082 | **0.036** | **+0.045** | −0.020 … +0.110 |
| Confluence (Fib as vote) | 546 | 46.7% | +0.031 | **0.020** | **+0.011** | −0.068 … +0.089 |
| CRT + TBS | 2491 | 44.6% | +0.059 | **0.054** | **+0.005** | −0.050 … +0.060 |

Fee per trade against the same engines at 15m/1h:

| engine | 15m/1h | 4h/1d | change |
|---|---|---|---|
| Confluence | 0.140R | 0.020R | **7× cheaper** |
| ICT | 0.265R | 0.036R | **7× cheaper** |
| CRT | 0.480R | 0.054R | **9× cheaper** |

**All three engines flipped from negative to positive on net.** ICT −0.195 →
+0.045. CRT −0.514 → +0.005. Confluence −0.112 → +0.011. Gross barely moved;
the fee column did all of it. Cost in R = fee% ÷ stop%, and wider stops on
bigger bars shrink the denominator's grip. This is the mechanism the whole
checklist has been pointing at, now isolated.

**Confluence's advantage over ICT disappeared, as predicted.** Its 15m/1h lead
was entirely the fee (0.140 vs 0.265). Remove the fee as the deciding term and
ICT — the better direction-caller, +0.082R gross against +0.031R — moves ahead.
The prediction was made before the run; it held.

**Nothing clears zero.** All three CIs still cross it. ICT is closest
(−0.020 … +0.110) and is the only one worth pursuing. Sample size is no longer
the problem — 546/1019/2491 resolved, all past the 200 bar — statistical
significance is.

**Caveat on the Confluence row: 71% expired unresolved at hold 12.** Its number
is mostly "where price was 12 bars later", not its own targets. Least
trustworthy of the three; re-run it with a longer hold before comparing.

### Status

Not "profitable". **"No longer reliably losing, on the right timeframe."**
The next step is out-of-sample confirmation on ICT at 4h/1d, not more engines.

---

## ICT 2022 and Confluence REMOVED (9 Aug 2026)

Both engines removed at the user's request. `crt` is now the default; `rules`
and `llm` remain. Recoverable from git — `ml/ict_signal.py`,
`ml/ict_structure.py`, `ml/confluence_signal.py`.

Note for the record: ICT was the best-measured engine at the time of removal
(+0.045R at 4h/1d here, +0.071R OOS in the section above). The 4h/1d and
ensemble tables remain valid history but are no longer reproducible with
`ml/measure.py` without restoring those files first.

## CRT and rules mapped on 15m / 1h (9 Aug 2026)

7 instruments × 2 timeframes × 2 engines, 1000 bars/cell, hold 12, 0.10%
round trip. Full per-cell table in `SIGNAL-CHECKLIST.md`.

| engine | n | win% | gross R | fee R | **NET R** | 95% CI |
|---|---|---|---|---|---|---|
| CRT + TBS | 3633 | 38.3% | +0.003 | 0.535 | **−0.532** | −0.579 … −0.485 |
| rules | 10191 | 34.7% | +0.012 | 0.386 | **−0.375** | −0.401 … −0.348 |

**Not one of the 28 cells is positive after cost.** Best is ETH/USDT 1h rules
at exactly ±0.000R; worst is ^NSEI 15m CRT at −0.908R. Both engine totals are
reliably negative on samples far past the 200-signal bar.

**1h beats 15m in every single instrument, both engines, no exceptions.**

**Best win rate and best net are different engines.** CRT wins more often
(38.3% vs 34.7%) and loses more (−0.532 vs −0.375), because it pays 0.535R per
trade in fees against 0.386R. Selecting on win rate picks the worse engine.

---

## 4h / 1d re-measured, with an out-of-sample split (7 Dec 2026)

**The 1d CRT edge did not survive fresh data.** Same harness, same method:
CRT and rules, 10 instruments (BTC, ETH, SOL, BNB, XRP, DOGE, ADA, LINK, GC=F,
^NSEI), 1000 bars per cell, hold 12, 0.10% round trip, entry at next-bar open.
Trades entered after 9 Aug 2026 are reported separately: that is data the
August run never saw.

```
python3 ml/measure.py --engines crt,rules --timeframes 4h,1d --hold 12 \
  --oos-after 2026-08-09 \
  --symbols "BTC/USDT,ETH/USDT,SOL/USDT,BNB/USDT,XRP/USDT,DOGE/USDT,ADA/USDT,LINK/USDT,GC=F,^NSEI"
```

| engine | tf | period | n | win% | fee R | **NET R** | 95% CI |
|---|---|---|---|---|---|---|---|
| CRT | 4h | before 9 Aug | 525 | 43.8% | 0.150 | −0.024 | −0.153 … +0.105 |
| CRT | 4h | **after** | 1773 | 43.0% | 0.076 | **−0.106** | −0.164 … −0.047 — reliably negative |
| CRT | 1d | before 9 Aug | 2160 | 47.0% | 0.036 | +0.025 | −0.031 … +0.082 |
| **CRT** | **1d** | **after** | **295** | **36.6%** | 0.032 | **−0.172** | **−0.324 … −0.021 — reliably negative** |
| rules | 4h | before 9 Aug | 1889 | 33.9% | 0.118 | −0.164 | −0.224 … −0.104 |
| rules | 4h | **after** | 5341 | 35.0% | 0.071 | **−0.099** | −0.134 … −0.064 — reliably negative |
| rules | 1d | before 9 Aug | 6445 | 37.1% | 0.032 | −0.014 | −0.046 … +0.018 |
| rules | 1d | **after** | 939 | 36.3% | 0.030 | **−0.041** | −0.126 … +0.044 — crosses zero |

Pooled over both periods: CRT 4,753 signals, **−0.041R** (CI −0.079 … −0.003);
rules 14,614 signals, **−0.066R** (CI −0.088 … −0.045). **Both reliably negative.**

### What it says

1. **CRT 1d was the one cell that looked positive, and it failed out of
   sample.** +0.025R before, −0.172R after, with a CI entirely below zero.
   This is the fourth backtest in this project to over-promise and be caught
   only by a split.
2. **On 1d the fee is no longer the problem.** It costs ~0.03R per trade. Gross
   is ~+0.02R: the engines do not call direction better than chance. Lower fees
   or a cheaper venue cannot fix that.
3. **Rules on 1d is the closest to break-even, and still not positive.**
   −0.014R then −0.041R. Close to zero is not the same as an edge.
4. **Nothing in Tiyaa has a measured edge after cost on any timeframe.** Treat
   the Signals page as paper-only research. Per the pattern in DEVELOPMENT.md,
   the answer is not another engine or filter.

### Changes made

- `backend/services/checklist.js`: 4h/1d cells replaced with this run; the
  timeframe check now takes the WORSE of the pooled and out-of-sample result,
  so CRT 1d is a **fail** (was a pass at +0.042R).
- `ml/measure.py`: loads bars directly from Binance/Yahoo when the
  `~/algotrader` package is absent (it no longer exists on this machine), drops
  Yahoo's unfinished last bar, and adds `--oos-after` for the split.

### The 19 Sep rules votes, measured (same run, same bars)

Three "confirmation" votes were added to `rules_signal.py` on 19 Sep without
measurement (double candlestick, trend pullback, S/R retest). They are not in
the committed engine; the rows above are the committed engine. Measured
alongside it:

| rules engine | n | 4h after 9 Aug | 1d after 9 Aug | pooled NET R | 95% CI |
|---|---|---|---|---|---|
| committed | 14,614 | −0.099 | −0.041 | **−0.066** | −0.088 … −0.045 |
| + 19 Sep votes | 15,212 | −0.051 | −0.009 | **−0.043** | −0.064 … −0.022 |

The votes measured about +0.02R better, the first time adding evidence has not
made things worse in this project. It does not change the answer: both
versions are reliably negative, the CIs overlap, and this is one unsplit-by-
design comparison. Not enough to adopt; enough to keep and re-test.

Caveats: ^NSEI 4h is resampled from 60m in UTC 4-hour buckets, so its bar
boundaries do not match the session; gold is GC=F futures, as in August. Per-cell
numbers in the checklist are whole-window and unsplit.
