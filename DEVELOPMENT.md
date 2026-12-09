# Tiyaa.ai — development record

What this system is, what has been measured, and what was tried and rejected.
Written so the next person (or the next session) does not repeat work that has
already been done and disproved.

---

## 0. 9 Dec 2026: engines removed, measurement replayed

**Sections 1-11 below describe the earlier engine-based system and are kept as a record.**
What Tiyaa is now is in README.md: levels, a trade planner for the trader's own direction,
a confirmation of each plan from replayed history, and a measured lean. No direction it computes
has an edge yet.

Removed, because every measurement said they lose after costs or nothing used them:
- the signal engines `ml/rules_signal.py`, `ml/smc_signal.py`, `ml/llm_signal.py`, `ml/market_state.py`,
  their runner `ml/analyze_chart.py` and harness `ml/measure.py` (Strategy Lab: engine_rules and CRT
  lost in all 24 runs; engine_smc made 4 trades in 9 runs), and their Lab wrappers;
- backend routes `analysis`, `signals`, `signal-board`, the WebSocket push, the checklist, the old
  pages on :3000 (`backend/public`), the signal tables' code in `db.js`, the `ws` and Anthropic SDK
  packages, the MCP tool `tiyaa_signals`, `SIGNAL-CHECKLIST.md`, `TRADING-CHECKLIST.md`.
  Git history has all of it.

Replayed on the last 60 days (`webui/sentiment/confirm.py`, 300-680 moments per instrument):
- **The lean** matched the next hour's move 47-57% of the time: NIFTY 57% (z 2.0), BANKNIFTY 52%,
  BTC 51%, EURUSD 47%, XAUUSD 48%. A coin flip, except
- **NIFTY's opening-range reading: 63.5% of 192 (z 3.8)**, the one reading worth testing as a signal.
- **The sentiment call** (lean + Take plan) lost or broke even everywhere (NIFTY -0.14R over 13,
  XAUUSD -0.65R over 64); EURUSD +0.04R over 62 is not distinguishable from zero.
- **Planner plans** averaged below zero after costs in most R:R bands; far targets (R:R 2.5+) were
  rarely reached. Plans the lean agreed with did not do better than plans it opposed.

**Blockers cleared (9 Dec 2026)**: one start script with keep-awake and an optional login item;
holidays read from the data; costs as one saved setting by market (gold and MCX now separate; the Lab
used to charge XAUUSD the crypto 0.10%); NSE index history from Upstox since Jan 2022; the replay made
fast enough for years (pivot search bounded, plan scoring on a 100-bar slice) and stored daily; 18 unit
tests (`webui/tests`). Removed: the Analyze page, candlestick patterns (never measured), the web
Sentiment page. Findings on the longer replays:
- NIFTY, 1,223 days: the lean matched the next hour 53.6% of 3,533 times (z 4.3); opening range 54.0%
  (z 4.9), 15m trend 53.7% (z 4.6). Real but small: the planner's plans still lose about -0.19R after
  costs whether the lean agrees or not, and the opening-range breakout loses on 3 years of 15m (754
  trades, about -0.1R).
- BTC and gold, since 2021: the lean was right only 46.6% and 46.1% (z -9), i.e. reliably WRONG over the
  next hour: price tends to reverse what the readings show. A lead for mean-reversion tests, not a signal.

**BTC and gold tested on years of history (9 Dec 2026)**, `webui/research/tests.py`. Chosen on the
earlier 70%, judged on the later 30% (from Feb 2024 for BTC), costs 0.10% crypto, 0.03% gold:
- BTC trend-following (EMA 20/50, 50/200 and Donchian 20/55, on 4h and daily): 7 of 8 variants made money
  in both periods (later 30%: about +0.18 to +0.20R a trade on 4h). But no variant cleared the bar: the
  picked one (EMA 50/200 4h) did +0.19R over 33 trades, likely range -0.35 to +0.87, and coin flips with
  the same trailing exits did as well 6% of the time. Donchian 20 4h: +0.20R over 175, range -0.13 to
  +0.57, coin flips 6%. On ETH smaller (+0.06 to +0.15R) and coin flips 34-46%. Closest to a real edge;
  not proven. Win rate is only 27-37%, so long losing runs (max drawdown 11-20R) are normal.
- BTC funding-rate extremes (90th/97th percentile, contrarian or follow, 6 or 18 bars): every variant
  negative on the later 30%. No edge.
- Gold London (07:00 UTC) and New York (13:30 UTC) opening-range breakouts on 15m: negative in the
  earlier period, about zero later (380-464 trades). No edge.
- Gold trend (4h, daily): the picked variant +0.21R over 44 trades, range -0.37 to +1.04, coin flips 35%.
  Too few trades; not proven.

**NSE opening-range breakout tested as a signal (9 Dec 2026)**, `webui/lab/strategies/nse_opening_range.py`:
first close outside the opening range, enter next open, stop at the range's far side or middle, no
target / 1R / 2R, out by 15:15 IST, 0.05% costs. Six variants fixed in advance; the best picked on the
first 70% of days and judged only on the last 30%.
- NIFTY, 15-min range, 60 days of 15m bars: picked variant (stop at middle, no target) +0.46R on the
  first 39 trades, **+0.02R on the last 18** (95% range -0.59 to +0.72). Not shown to work.
- NIFTY, first-hour range, 2 years of 1h bars: every variant positive on the first 70% (254 trades,
  up to +0.17R) and **negative on the last 30%** (115 trades, -0.03 to -0.07R).
- Same rule elsewhere: BANKNIFTY loses on both; SENSEX 1h positive then negative; SENSEX 15m positive in
  both halves (+0.36R / +0.16R) but on 39 + 18 trades, the same market as NIFTY, so not independent.
- Verdict: the reading's 63.5% next-hour hit rate does not survive stops and costs as a trade. Not wired
  into the panel. Kept in the Lab so it can be re-run as data grows. The 15-min-range version needs more
  than the 60 days of free 15m history to be decided.

---

## 1. What it is

A rule-based trading signal engine with a web UI and a Chrome extension.

```
ml/analyze_chart.py     indicator votes -> BUY / SELL / HOLD, ATR-based exits
ml/indicators.py        RSI, MACD, SMA, Bollinger, ATR, OBV
ml/patterns.py          candlestick patterns, support/resistance
ml/market_state.py      ADX-based regime detection (reported, not weighted)
ml/smc.py               market structure, FVG, order blocks (structure only is used)
ml/ema_signal.py        EMA signal line — the trend check
backend/                Node API, SQLite, integrity monitor, outcome resolver
                        (no external API keys — market data needs none)
extension/              MV3 popup + on-chart panel
```

Data: Binance for crypto and spot gold (via PAXG), Yahoo for stocks, indices,
forex.

---

## 2. Current configuration

| | |
|---|---|
| Exit profile | `legacy` — stop 1.0×ATR, target 2.0×ATR, R:R 2.0 |
| Set by | `TIYAA_EXITS=legacy` in the server environment |
| Timeframe to trade | **1h only** |
| Verdict mode | `original` (DEFAULT) — 7 checks, SMA20/50 trend, TAKE at 6/7 **with trend alignment mandatory** |
| Stricter option | `TIYAA_VERDICT=strict` — 8 checks, EMA trend + structure veto, TAKE at 8/8 |
| External APIs | **none** — LLM and vision both removed; no keys to configure |
| Challenger tracked | `v2` (stop 2.5 / target 1.5) via the A/B |

Start the server:

```bash
cd ~/adirah-replica/backend && TIYAA_EXITS=legacy nohup npm start >> server.log 2>&1 & disown
```

Omitting `TIYAA_EXITS=legacy` silently reverts to `v2`, which has a 2.5× wider
stop and therefore needs ~2.5× smaller positions. This is the one way the
configuration undoes itself unnoticed.

---

## 3. The checklist (7 items — LIVE default, `TIYAA_VERDICT=original`)

1. Directional signal — BUY or SELL, not HOLD
2. Confidence >= 60%
3. **Trend alignment** — SMA20 vs SMA50 on the side of the trade. **MANDATORY**
4. RSI not contrarian — BUY with RSI < 60, SELL with RSI > 40
5. MACD confirms
6. Confirming pattern — at least one aligned candlestick pattern
7. Timing is fresh

**TAKE = 6 of 7 AND trend alignment passes.** One check may fail, but not the one
that decides whether you are trading with the market or against it.

Measured on 1h, BTC/ETH/XAU/SOL:

| Gate | n | Win | Expectancy | CI95 |
|---|---|---|---|---|
| TAKE 6/7 as-is | 961 | 36% | +0.048R | [-0.029, +0.124] |
| ...of those, counter-trend | 369 | 30% | -0.062R | — |
| **TAKE 6/7 + trend required (LIVE)** | **592** | **39%** | **+0.117R** | **[+0.015, +0.218]** |
| TAKE 7/7 (everything) | 76 | 39% | +0.118R | [-0.168, +0.405] |

Held out-of-sample: +0.107R -> +0.236R. It also beats the 7/7 gate, which buys the
same expectancy for an eighth of the signals.

Missing data **fails** a check. Treating "unknown" as agreement turns a veto into
a rubber stamp.

### The 8-item strict gate is OPT-IN, not live

`TIYAA_VERDICT=strict` swaps trend to EMA21+slope, adds an SMC structure veto, and
requires all 8. It measured better (+0.303R) but on 89 samples swinging -0.039R to
+0.763R across halves, and it fired on 2.9% of signals — the green light stopped
appearing. Rolled back 1 Aug 2026. See section 5b.

---

## 4. Measured results

All on 1h, BTC/ETH/XAU/SOL, ~1000 bars each, legacy exits unless stated.

### The gate

| Population | n | Win% | Expectancy | 95% CI |
|---|---|---|---|---|
| All directional signals | 3109 | 32% | −0.020R | [−0.066, +0.026] |
| TAKE at ≥6/7 (old, diluted) | 1208 | — | +0.014R | [−0.054, +0.082] |
| **TAKE at 8/8 (current)** | **89** | **47%** | **+0.303R** | **[+0.031, +0.575]** |

**The TAKE gate is NOT stable across a 60/40 split:**

```
first 60% : 31% win, −0.039R
last  40% : 65% win, +0.763R
```

The +0.303R headline is the average of a losing half and a winning half. Treat
it as unconfirmed until the live record says otherwise.

### Frequency per instrument

| Symbol | TAKEs/week | TAKEs/month | Win% | Expectancy |
|---|---|---|---|---|
| BTC-USD | 5.7 | 24.5 | 63% | +0.706R |
| ETH-USD | 3.2 | 13.7 | 60% | +0.421R |
| XAUUSD | 4.9 | 20.9 | 30% | −0.069R |
| Combined | ~13.8 | ~59 | 50% | +0.366R |

Per-instrument samples are 19–34. A single instrument's win rate on 19 trades
swings 15 points on luck alone. Do not treat 63% as a property of BTC.

### Timeframes (live record, all instruments)

| | n | Win% | Expectancy |
|---|---|---|---|
| 1h | 250 | 37% | **+0.084R** |
| 15m | 612 | 30% | −0.090R |
| 5m | 121 | 42% | +0.107R |

1h is the only timeframe with a defensible edge. 15m loses on the largest
sample in the record.

### Does the engine beat a coin flip?

| Entries | Exits | Expectancy | Edge from signals |
|---|---|---|---|
| Rule engine | legacy | −0.021R | **+0.083R** |
| Coin flip | legacy | −0.104R | — |
| Rule engine | v2 | +0.100R | +0.029R |
| Coin flip | v2 | +0.070R | — |

The signals are real but modest. Note that a coin flip is profitable under v2
exits — most of v2's edge is exit geometry, not signal quality.

---

## 5. Tried and REJECTED — do not retry without new evidence

| Idea | Result |
|---|---|
| Treat trend-read consensus as a confidence score | The engine computes 5 directional trend reads; a panel showing "N of 5 agree" invites reading a high count as a better trade. Measured on 3047 signals, 1h: 0/5 -0.011R, 1/5 +0.027R, 2/5 -0.014R, 3/5 -0.057R, 4/5 -0.041R, 5/5 +0.080R. Pearson r between the tally and the outcome is -0.0009, non-monotonic, and unstable across the split (3/5 goes +0.083R IS to -0.222R OS). The tally is DESCRIPTIVE and the UI says so. Individual reads DO carry signal: smc agreeing +0.091R / disagreeing -0.166R [-0.235,-0.098]; ema_slope agreeing +0.077R [+0.005,+0.149]. Two are INVERTED on this sample — htf_bias agreeing -0.134R vs disagreeing +0.122R, price_72 agreeing -0.100R vs disagreeing +0.064R — consistent with a mean-reverting engine. |
| Require price direction to agree with the SMA cross | The cross lags: on 3 Aug 2026 BTC was -4.27% on the week and ETH -6.05%, and the cross read UPTREND on both, so BUY setups appeared in a falling market. Tested on 2529 signals, 1h, walk-forward, paired: also requiring 6h price direction dropped signals running +0.119R, 24h dropped +0.099R, 72h dropped +0.208R. All REMOVE WINNERS. Split by 72h direction, the DISAGREEING TAKEs returned +0.208R [+0.049, +0.367] vs +0.024R for agreeing ones — the counter-direction signals are the better half. The engine is buying weakness near support; the edge is mean-reversion, not momentum. Reported as context (trend_lags_price), gate unchanged. |
| Require the candlestick pattern to AGREE with the trade | The checklist item is `patterns.length > 0` — any pattern passes, so a BUY ticks it on a Shooting Star. 22% of directional signals carry a bullish AND a bearish pattern at once. Tested on 3116 signals, 1h, walk-forward 60/40, paired on the disagreements: requiring an agreeing pattern dropped signals that ran +0.096R; requiring agreeing>opposing dropped signals that ran +0.007R. Both DELETE PROFITABLE SIGNALS, and the dropped set swings -0.116R IS to +0.400R OS — no stable effect. Gate unchanged; the check was RELABELLED "Pattern present" (it never established confirmation) and contradictions are reported as context. |
| Blame gold's signals on PAXG illiquidity | PAXGUSDT is genuinely thin — $235K/h vs BTC's $27M/h, 637 trades/h vs 74,544, and 42% of its bars are near-doji vs BTC's 16%. The hypothesis that this inflates gold's pattern check is WRONG: the check passes 88.6% of the time on XAUUSD, 87.4% on BTC and 91.7% on ETH. Gold is not an outlier. PAXG also tracks gold correctly (r=0.993 hourly vs GC=F, 0.366% vs 0.395% stdev), and its ~1.3% discount to GC=F is contango, not error. |
| SMA deadband on the trend check | The trend check is a hard SMA20-vs-SMA50 compare with no minimum separation, so when the averages converge it reads noise (seen live on ETH 1h, 0.01 apart deciding the verdict). Tested on 2528 signals, 1h, walk-forward 60/40, PAIRED on the signals where the gates disagree. Making the check FAIL inside the band deletes profitable signals: dropped signals ran +0.000R at 0.10xATR and +0.096R at 0.25xATR. Falling back to price-vs-SMA50 looked best on the population (+0.158R vs +0.113R) but the benefit is entirely in-sample: added signals ran +0.938R IS then -0.030R OS at 0.25xATR, and +0.542R IS then -0.140R OS at 0.50xATR. Fourth candidate killed by the split. The converged-SMA condition is now REPORTED as market context (info severity), not corrected. |
| Market-state vote weighting | BTC −0.024R → −0.140R. Weights neutralised, then removed. |
| Higher-timeframe vote weighting | Worse on BTC, ETH, gold. Removed. |
| Chart patterns (double top, H&S…) | ETH +0.084R → −0.008R. File deleted. |
| Momentum-only (drop reversion votes) | −0.057R, worse than the blend. |
| Breakeven stop (`be` profile) | Lost at every arm level across 3091 paired signals, monotone. Deleted. |
| SMC fair value gaps | −0.108R |
| SMC order blocks | −0.152R |
| SMC BOS/CHoCH events | −0.153R |
| EMA + ADX gate | Costs ~0.026R vs slope alone |
| EMA + higher-timeframe agreement | +0.082R → −0.015R |
| Premium tier above TAKE (7 candidates) | **Every one worse than TAKE itself** |
| More candlestick patterns | None of the 7 existing ones clears zero; Shooting Star is reliably −0.321R |

**Pattern across every attempt: adding evidence made results worse. Only
subtraction — filtering, tightening, removing — ever helped.**

---

## 5b. Rolled back 1 Aug 2026 — the strict gate

The 8/8 gate was reverted to the original 6/7 by default, at the user's request,
after they reported the app had stopped being usable.

They were right and the reasoning is worth keeping. Strict measured better
(+0.303R vs +0.014R) but that rests on 89 backtested samples which swing from
-0.039R to +0.763R across halves, and it fired on 2.9% of signals — the green
light effectively stopped appearing. Three earlier backtests in the same session
had already over-promised and been caught only by walk-forward, so the evidence
was never strong enough to justify making the tool unusable.

The signal ENGINE was never involved: verified byte-identical across 476 and 595
bars. Only the label on top changed.

Strict remains available as `TIYAA_VERDICT=strict`. Which gate is actually
better gets settled by the live record at /api/v1/track-record, not by picking
the flattering backtest.

Default is `original` deliberately: TIYAA_EXITS already reverts silently when
forgotten, and a second such footgun would be worse than the problem it solves.

---

## 6. Accepted and shipped

**Live in the default configuration:**

| Change | Why |
|---|---|
| Trend alignment mandatory for TAKE | At a bare 6/7 the failing check was the trend one 38% of the time — a green BUY under both moving averages. Requiring it: +0.048R -> +0.117R [+0.015, +0.218], holding out-of-sample +0.107R -> +0.236R. Beats the 7/7 gate (+0.118R) with 8x the signals |

**Built, measured, and OPT-IN only (`TIYAA_VERDICT=strict`) — these are NOT live:**

| Change | Measured | Why it is not the default |
|---|---|---|
| Strict TAKE (8/8) | +0.014R -> +0.356R when one failure is disallowed | Fires on 2.9% of signals. The green light stopped appearing; evidence was 89 samples swinging -0.039R to +0.763R across halves |
| SMC structure as a veto | Signals against structure: -0.151R [-0.202, -0.099], excludes zero. Held OOS: +0.052R -> +0.056R | Only reachable inside the strict gate |
| EMA21+slope replacing SMA20/50 | SMA fails OOS (+0.116R -> -0.025R); EMA holds (+0.080R -> +0.149R) | Rolled back with the strict gate on 1 Aug 2026 |

The engine (`ml/analyze_chart.py`) still computes SMC and the EMA line on every
run and reports them. Neither votes on the signal in either mode.

---

## 7. Bugs found and fixed (in order)

1. **Timeframe validation** — invalid timeframes silently defaulted; now 400.
2. **Forex precision** — fixed 4 decimals broke EUR/USD; R:R showed 2.0 when it was 1.875. Now scales with price magnitude.
3. **Gold was futures, not spot** — `XAUUSD` resolved to `GC=F`, ~1.48% away from a spot chart. Now routes to PAXG (0.09%). Futures remain as `GOLDFUT`.
4. **Symbol fragmentation** — BTC stored under six names, splitting its record and defeating the per-candle dedupe. `canonicalSymbol()` now gives one identity per instrument.
5. **Gap detection cried wolf** — counted overnight and weekend closes as missing data. Now distinguishes structural gaps (long or recurring) from real dropouts; crypto is exempt since it trades 24/7.
6. **"Data lagging" on closed markets** — blamed the feed for a shut exchange.
7. **Fabricated expiries** — `evaluateOutcome` could not tell "no candle hit the target" from "we have no candles", and marked unobserved windows as expired at 0R. Now leaves them pending.
8. **Auto-detect read the price as the symbol** — TradingView titles lead with the last price, so `"64,433.50 BTCUSD.P"` yielded the instrument `64`.
9. **Extension needed a reload after every analysis** — no retry when Chrome had idled out the MV3 service worker. The on-chart panel refreshes on the same ~30s cadence Chrome uses to sleep it.
10. **Diluted TAKE** — the gate allowed one failing check; 40% of the time it was the trend check.
11. **Lazy outcome resolution** — outcomes only scored when a symbol was opened, so 919 signals aged out and can never be judged. Background resolver added.
12. **Verdict never persisted** — the checklist result was computed, rendered and discarded, so the gate could not be measured from the record at all.

---

## 7b. Risk profile (added 1 Aug 2026)

Every directional signal carries a `risk` block: LONG/SHORT, risk and reward in
points and as a % of entry, ATR as a % (volatility context), and the sizing
arithmetic.

The R:R RATIO is deliberately de-emphasised — exits are fixed ATR multiples, so
it reads 2.0 on every signal and carries no information. What varies, and what
decides whether a trade is sane, is the SIZE of the risk: the same 1xATR stop is
0.23% of price on a quiet BTC bar and over 1% on a violent one.

Position size is a CALCULATOR, not a recommendation. The user enters what they
are willing to risk; the app converts it to units. It never suggests an amount,
because that depends on account size and tolerance which the app does not know.

It also flags exposure: a tight stop necessarily produces a large notional
(risking 5000 on a 0.13% stop is a ~3.9M position, 775x the risk amount). That
is correct arithmetic, but a gap through the stop loses in proportion to
notional rather than to the intended risk, so it is stated rather than left to
be discovered.

## 8. Known limitations

- **No transaction-cost model.** Every figure above is gross. Estimated drag:
  ~0.21R on legacy exits (1×ATR stop), ~0.084R on v2 (2.5×ATR). On a +0.303R
  gate that is 69% and 28% of the edge respectively. **This is the largest
  unmeasured risk in the project.**
- **43% of stored signals have a known outcome.** 919 are permanently
  unjudgeable (pre-date the background resolver). Every historical measurement
  used that biased subset.
- **Verdicts are stored only from 1 Aug 2026.** Earlier rows cannot be counted
  toward the track record.
- **Samples are small.** The gate rests on 89 backtested signals and zero live
  resolved ones.
- **Backtests over-promised three times** in one session — v2 exits, the SMC
  premium tier, and the TAKE+structure combination. Each was caught only by
  walk-forward. Trust nothing here that has not been split-tested.

---

## 9. What to do next

**Nothing, for about three months.** Let the record accumulate.

Check progress:

```bash
curl -s localhost:3000/api/v1/track-record | python3 -m json.tool
```

| Milestone | ETA at ~14 TAKEs/week | Meaning |
|---|---|---|
| 30 resolved | ~3 weeks | first honest read |
| 100 resolved | ~7 weeks | interval tight enough to act on |
| 150 resolved | ~11 weeks | confirmed or refuted |

`edge_confirmed` requires **both** ≥100 resolved **and** a 95% interval clearing
zero. It will report `edge_refuted` just as readily.

Ranked work, if any:

1. **Transaction-cost model** — free to build, and it decides whether the rest
   matters. Needs the real fee schedule, typical spread, and market vs limit.
2. **Diversify instruments** — the closest thing to a free lunch; 37 are
   already supported.
3. **Journal actual fills** — signal price vs fill price is your real slippage.
4. **Re-fit exits quarterly**, walk-forward, adopt only if out-of-sample holds.

---

## 10. Operating notes

- `chrome://extensions` → ⟳ after any change under `extension/`.
- "service worker (Inactive)" is normal in MV3 and needs no action.
- The home directory `/Users/gauravghosh` is also a git repo containing
  `Documents/`, `Library/` and `.zsh_history`. **Never push from there.** This
  project has its own repo.
- `backend/.env` and `backend/config.json` hold API keys and are gitignored.
- Restarting: kill first, wait for the port, then start — a bare restart hits
  `EADDRINUSE` and the new process dies silently.

---

## 11. The honest summary

As instrumentation this is good: integrity monitoring that tells a closed market
from a broken feed, parallel A/B on identical bars, walk-forward validation that
caught three bad calls, and failed experiments recorded so they are not retried.

As a proven trading system it is **unproven**. Overall expectancy across ~1100
resolved trades is roughly flat. The edge lives in a 2.9% slice measured on 89
backtested samples that do not agree with themselves across halves, before any
transaction costs.

Win rate is a dial, not an achievement: 97% is available today by moving the
target to 0.1×ATR, and it loses money. The most profitable configuration on this
data wins 36% of the time.

The next real milestone is not a feature. It is 150 resolved TAKE signals.
