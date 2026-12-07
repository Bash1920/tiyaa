# Confirming a signal — 15m / 1h

Two things: the engine/instrument map for these timeframes, and the per-signal
go/no-go. Both are built from measurement, not opinion. Reproduce with
`python3 ml/measure.py --engines crt,rules --timeframes 15m,1h --hold 12`.

> **Read this first.** Across 7 instruments × 2 timeframes × 2 engines — 28
> cells, 13,824 resolved signals — **not one cell is positive after cost.** The
> best is exactly break-even. The map below ranks how *badly* each cell loses.
> It is a guide to which cells are least bad, not a licence to trade them.

---

## 1. The map (9 Aug 2026, 1000 bars/cell, hold 12, 0.10% round trip)

### 1h — every cell beats its 15m equivalent

| instrument | engine | n | **win%** | net R |
|---|---|---|---|---|
| XRP/USDT | CRT | 266 | **47.4%** | −0.131 |
| BNB/USDT | CRT | 272 | **46.0%** | −0.233 |
| SOL/USDT | CRT | 263 | **45.2%** | −0.130 |
| ETH/USDT | CRT | 262 | 42.7% | −0.185 |
| GC=F | rules | 732 | 42.3% | **−0.045** |
| ETH/USDT | rules | 754 | 41.1% | **±0.000** |
| BTC/USDT | CRT | 249 | 41.0% | −0.364 |
| ^NSEI | CRT | 249 | 41.0% | −0.399 |
| ^NSEI | rules | 750 | 39.2% | −0.112 |
| BNB/USDT | rules | 744 | 36.0% | −0.204 |
| SOL/USDT | rules | 701 | 35.1% | −0.204 |
| BTC/USDT | rules | 730 | 35.1% | −0.209 |
| XRP/USDT | rules | 726 | 33.1% | −0.258 |
| GC=F | CRT | 195 | 30.8% | −0.558 |

### 15m — avoid

Best cell is XRP CRT at 39.1% win and **−0.596R**. Worst is ^NSEI CRT at
−0.908R. Every 15m cell is worse than the same instrument's 1h cell, without
exception. The reason is in the fee column, not the direction calls.

### Engine totals

| engine | n | win% | gross R | fee R | **NET R** |
|---|---|---|---|---|---|
| CRT + TBS | 3633 | **38.3%** | +0.003 | 0.535 | **−0.532** |
| rules | 10191 | 34.7% | +0.012 | **0.386** | **−0.375** |

---

## 2. Best win rate and best net are different engines

This is the trap, and it is why "map for best win rate" needs a caveat.

- **Best win rate: CRT.** 38.3% against rules' 34.7%. On 1h crypto it reaches
  45–47%.
- **Best net: rules.** −0.375R against CRT's −0.532R.

CRT wins more often and loses more money, because it pays **0.535R per trade in
fees against rules' 0.386R**. Cost in R = fee% ÷ stop%; CRT's stops are tighter,
so the same 0.10% eats a bigger share of every trade.

Picking by win rate selects the worse engine. If you want one rule:

> **1h, CRT, on liquid crypto (XRP / BNB / SOL / ETH)** for the highest strike
> rate — 45–47%, still −0.13 to −0.23R after cost.
>
> **1h, rules, on ETH / GC=F / ^NSEI** for the least loss — 0.000 to −0.112R.

---

## 3. Per-signal go/no-go

Every box must be ticked. Any single "no" is a skip — there is always another
signal, and on this evidence skipping is the higher-expectancy action.

### Before the signal exists

- [ ] **Timeframe is 1h, not 15m.** Every measured 15m cell is worse than its
      1h counterpart. This is the largest single lever in the whole project.
- [ ] **The instrument/engine pair appears in the map above.** Anything not
      measured is unknown, not neutral.
- [ ] **You know your actual round-trip fee.** Everything here assumes 0.10%.
      At 0.20% every net number roughly doubles in the wrong direction.

### The signal itself

- [ ] **Stop width ÷ entry ≥ 1.0%.** This is the one that decides profitability.
      Cost in R = fee% ÷ stop%. At a 0.5% stop and 0.10% fee you start every
      trade 0.20R down; at 2.0% you start 0.05R down. If the stop is tighter
      than 1%, the fee is the trade.
- [ ] **Target is reachable in the hold window.** If it needs 3R and the engine
      historically resolves in 12 bars, it will expire, and expired trades score
      at wherever price happened to be.
- [ ] **Regime is not dead.** ADX under ~12 means nothing is moving and the
      stop gets hit by noise.
- [ ] **Market structure is not opposing.** In the ensemble tests, structure
      agreement was the *only* filter that improved net (−0.167 vs −0.195);
      every score-based filter made it worse.

### Before sizing it

- [ ] **This is paper, not money.** No engine in this project has cleared the
      bar in `TRADING-CHECKLIST.md`: 200+ resolved signals with a net CI
      clearing zero. Sample size is no longer the obstacle — significance is.
- [ ] **You are not chasing win rate.** Measured directly: filtering ICT to
      50.5% win produced a *worse* net than leaving it at 48.7%. Win rate is a
      vanity metric here.
- [ ] **You logged it.** A signal you did not record cannot be measured, and
      unmeasured trading is how the `rules` engine survived 13,500 losing
      signals before anyone counted.

---

## 4. What would actually change these numbers

Nothing in signal selection — that has now been tested to exhaustion across
four engines, three filters and two ensembles. Only two levers move net:

1. **Bigger bars.** At 4h/1d the same engines pay 0.02–0.05R in fees instead of
   0.39–0.54R, and all of them flip positive. That table is in
   `TRADING-CHECKLIST.md`. It is the finding this checklist exists in spite of.
2. **Lower fees.** Maker-only or a cheaper venue scales the entire fee column
   down linearly.

If you are committed to 15m/1h, lever 2 is the only one available to you.
