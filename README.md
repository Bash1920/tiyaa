# Tiyaa.ai — AI Stock Chart Analysis

Chrome extension + backend that analyzes stock charts in real time: technical
indicators, candlestick pattern recognition, support/resistance detection, and
aggregated BUY/SELL/HOLD signals with entry/target/stop levels.

> **Educational tool only — not financial advice.** Signals are rule-based
> technical analysis, not predictions.

## Architecture

```
Chrome Extension  ──►  Node.js API (Express + ws)  ──►  Python engine (pandas)
 overlay + popup        REST + WebSocket, SQLite         indicators, patterns,
                        Yahoo Finance ingestion          signal generation
```

Deviations from the original design doc, chosen so everything runs locally with
zero accounts or native builds:

| Design doc | This build | Why |
|---|---|---|
| Polygon/AlphaVantage feeds | Yahoo Finance chart API | free, no API key |
| PostgreSQL + TimescaleDB | SQLite (`node:sqlite`, built into Node 22.13+) | zero setup, same schema shape |
| TA-Lib | pure pandas/numpy implementations | TA-Lib needs a native C build; the doc's models were placeholders anyway |
| TensorFlow CNN/LSTM | rule-based ensemble (`rules-v1`) | honest baseline; ML can be swapped in at `ml/analyze_chart.py` |
| Redis cache | in-process cache (30s TTL) | sufficient at MVP scale |

## Quick start

```bash
# 1. Backend (Python venv is already created in ml/venv)
cd backend
npm install
npm start          # http://localhost:3000 — open it for a live demo UI

# 2. Web UI (the extension reads everything through it)
cd webui && venv/bin/python app.py   # http://localhost:5055

# 3. Extension
#    chrome://extensions → enable Developer mode → Load unpacked → select extension/
```

Click the Tiyaa icon to open the **side panel**. It follows the chart in the active tab
(TradingView, Kite, Groww, Upstox, Dhan, Binance, Delta, Yahoo, Investing; on other sites it
reads the tab title), maps the symbol and interval to Tiyaa's names (`NSE:NIFTY1!` → `NIFTY`,
`BANKNIFTY24DECFUT` → `BANKNIFTY`, a 30m chart → 15m), and shows three tabs: **Sentiment**
(the day's levels first: range to trade, where price sits in it, expected day range, OI walls,
opening range, VWAP; then the lean and its readings), **F&O** (PCR, OI walls, max pain, straddle,
futures build-up) and **Test** (Lab strategies on the chart's timeframe with the test summary and AI
write-up). There is no trade-signal tab: every engine measured so far loses after costs, so direction
is left to your own chart reading and the panel supplies the levels. Under the levels, **Plan a trade**
takes the direction you read on your chart (▲ Buy / ▼ Sell) and sets entry (now), a stop just beyond the
nearest level behind price, target 1 at the nearest level ahead and target 2 at the next, all inside the
expected day range, with a verdict on R:R after costs: Take (1.5+), Marginal (1 to 1.5) or Skip (under
1). Plans opened while the market is open are logged to `webui/sentiment/plans.jsonl` and scored on the
5-minute candles that follow (target 1 or stop first), so the panel shows how the plans have worked out.
The sentiment's own Buy/Sell call (lean of 2+ readings and a Take plan) is logged and scored the same way
but stays hidden until it has 30 trades with a positive average after costs (`webui/sentiment/plan.py`). Each plan also gets a
**Confirmation**: the win rate it needs to break even after costs, `(1 + cost) / (R:R + 1)`, next to the
win rate similar plans actually achieved (same instrument and side, R:R in the same band). Those come from
replaying the planner's rules on the last 60 days of 15-minute candles (1h support/resistance, opening range,
VWAP, ATR expected range; OI walls and the lean cannot be replayed) plus your own scored plans. Go = beats
what it needs by 2+ standard errors and made money on average; Weak = beats it by less; Hold = within 1
standard error; Avoid = below it; under 30 similar plans = not enough history (`webui/sentiment/confirm.py`). The toolbar icon's badge shows the
lean (▲ / ▼ / –) for each tab, even with the panel closed; hover it for the range to trade. The 📌
button stops it following the chart. Read-only; it never places orders.

## API

| Endpoint | Description |
|---|---|
| `POST /api/v1/analysis/analyze-chart` | `{symbol, timeframe?, lookbackPeriods?}` → signal. Pass `data: [OHLCV]` to analyze your own candles. |
| `GET /api/v1/signals/:symbol?limit=20` | signal history (SQLite) |
| `GET /api/v1/market-data/:symbol?timeframe=5m` | normalized OHLCV candles |
| `GET /api/v1/insight/:symbol?tf=1h` | multi-timeframe description for the Analyze page (read-only) |
| `GET /api/v1/signal-board/:symbol` | SMC engine on 5m/15m/1h/4h/1d with entry/stop/target and measured results (read-only) |
| `GET /api/v1/fno/:symbol?expiry=&strikes=10` | futures, option chain, PCR, max pain, opening OI brief (Indian F&O; live from Groww when configured, else Upstox daily) |
| `GET /api/v1/quote/:symbol` | live NSE/BSE quote from Groww (404 when Groww is not configured) |
| `GET /api/v1/quote/status` | whether Groww is configured and signed in (never shows keys) |
| `GET /health` | health check |
| `WS /ws` | `{action:"subscribe", symbol, timeframe}` → pushed `{type:"signal"}` every 60s |

Timeframes: `5m`, `15m`, `1h`, `1d` (plus `1m`, `30m`, `1wk` on the API).

## Web UI (Python + Flask)

`webui/` is a Flask front end over the backend: **India Live** (index quotes and an opening OI brief per
index), **F&O** (futures, live option chain, OI chart), **Analyze** (any instrument: chart, levels, engine
signals per timeframe with their measured results, and a **Strategy tests** section that backtests the Lab's
strategies on the instrument being viewed) and **Strategy Lab** (phase 2). It forwards read-only
GET requests to the backend, so the backend must be running too.

```bash
cd ~/adirah-replica/webui && python3.12 -m venv venv && venv/bin/pip install -r requirements.txt   # once
cd ~/adirah-replica/webui && venv/bin/python app.py      # http://localhost:5055
```

`TIYAA_URL` (default `http://localhost:3000`) and `TIYAA_UI_PORT` (default `5055`) override the defaults.

### Strategy Lab

`webui/lab/` backtests strategy files on any instrument under the same rules as `ml/measure.py`: entry at
the next bar's open, a bar touching stop and target counts as the loss, and costs per market (crypto 0.10%,
forex 0.02%, other 0.05% round trip; override in the page). Every run is checked on the most recent 30% of
the history and against a coin flip with the same entries and exits, and logged to `webui/lab/runs.jsonl`.

Strategies are Python files in `webui/lab/strategies/`. Copy `_template.py`, edit `signals()`, then press
**Reload strategies** on the page. Starter set: Donchian breakout, EMA crossover, RSI-2 pullback, Bollinger
re-entry, London opening-range breakout, plus the current SMC and rules engines for comparison.
Crypto data comes from Binance, forex and US instruments from Yahoo, Indian instruments through the backend
(capped at 1000 bars).

Every test (Lab, Compare, Analyze) comes with a **test summary**: where it stands, findings on costs, win
rate vs payoff, how trades end, stop size, long vs short, older vs recent, dependence on a few big wins,
drawdown, time of day, weekday, trending vs ranging markets and the coin-flip check, then what to try next
and how it compares with your last run of the same test (`webui/lab/summary.py`). Every figure is computed
from the trades. **AI write-up** asks Groq (`GROQ_API_KEY` in `backend/.env`, model `TIYAA_LLM_MODEL`,
default `openai/gpt-oss-120b`) to reword those facts; any number it adds that is not in the test is flagged.

### Sentiment

`/sentiment` (and a one-line strip on the F&O and Analyze pages) shows, for any instrument, separate readings
each with its own direction: option writing near the money, PCR, futures build-up, India VIX (NSE/BSE F&O
only), opening range, VWAP (where there is volume) and trend on 15m/1h/1d. The lean is a count of those, not
a forecast. The **range to trade** runs between the put-OI and call-OI walls (or the nearest 1h support and
resistance), kept inside the **expected day range** from the ATM straddle (cross-checked with VIX) or ¾ of
the daily ATR. Snapshots are logged to `webui/sentiment/log.jsonl` (at most every 15 minutes, market hours
only; NIFTY and BANKNIFTY in the background) and scored: how often the lean and each reading matched the next
hour's direction, and how often the day stayed inside the expected range.

## Live Indian data from Groww (optional)

With a Groww Trade API subscription, NSE/BSE candles, a live quote strip, and a live option chain
(LTP, OI, IV, greeks, refreshed every 30 s) come from Groww. Without keys nothing changes: Upstox
and Yahoo serve as before, and any Groww failure falls back to them. MCX stays on Upstox (Groww's
API has no MCX). Tiyaa only calls Groww's market-data endpoints; it never places orders.

1. At groww.in/trade-api/api-keys choose **Generate TOTP token**. Keep the token and the TOTP secret
   (the base32 text behind the QR code).
2. Add both to `backend/.env` yourself:
   ```
   GROWW_API_KEY=<the TOTP token>
   GROWW_TOTP_SECRET=<the base32 secret>
   ```
3. Restart the backend and open `http://localhost:3000/api/v1/quote/status`: `token_ok: true` means
   it signed in. The token expires at 06:00 IST daily and Tiyaa renews it on its own.

`INDIA_DATA=upstox` turns Groww off without removing the keys.

## Tiyaa as an MCP server

`backend/mcp/tiyaa-mcp.mjs` exposes Tiyaa's analysis to Claude (or any MCP client) as read-only tools:
`tiyaa_analyze`, `tiyaa_signals`, `tiyaa_fno`, `tiyaa_opening_oi_brief`, `tiyaa_candles`, `tiyaa_quote`. It wraps a running
backend (`TIYAA_URL`, default `http://localhost:3000`), stores nothing and needs no keys. Register it once:

```bash
claude mcp add --scope user tiyaa -- node ~/adirah-replica/backend/mcp/tiyaa-mcp.mjs
```

The backend must be running (`npm start`) for the tools to answer.

## Layout

```
backend/            Express server, routes, SQLite, Yahoo ingestion
  services/         db.js · marketData.js · analysisService.js
  public/           demo dashboard served at /
ml/                 Python engine (venv/ inside)
  analyze_chart.py  stdin JSON → signal JSON
  indicators.py     SMA/EMA/RSI/MACD/Bollinger/ATR/OBV
  patterns.py       candlestick patterns + support/resistance
extension/          Manifest V3 side panel (panel.*), chart detection (detect.js, symbols.js)
```

## Screenshot mode (AI vision)

The popup's **"📷 Analyze visible chart with AI vision"** button captures the
visible tab and sends it to the Claude API (`claude-opus-4-8`, vision) via
`POST /api/v1/analysis/analyze-image`. The model returns a structured chart
read — signal, confidence, trend, patterns, support/resistance, entry/target/
stop, and a plain-language narrative — alongside the numeric rules signal.
This mirrors the real Adirah.ai mechanism (screenshot → vision AI, pay per query).

Two providers are supported — configure either in `backend/.env`
(`cp backend/.env.example backend/.env`, then restart the server):

| Provider | Key | Cost | Notes |
|---|---|---|---|
| **Groq** (default when key set) | `GROQ_API_KEY` — free at console.groq.com | **Free tier** | Llama 4 Scout vision; rate-limited but plenty for personal use |
| **Claude** | `ANTHROPIC_API_KEY` — console.anthropic.com (needs API credits) | ~$0.02–0.05/screenshot | `claude-opus-4-8`; strongest chart reading, schema-enforced output |

Force a provider with `VISION_PROVIDER=groq|claude`, or per request via the
`provider` field on `/analyze-image`.

## Signal logic (`rules-v1`)

Weighted votes from: RSI extremes, MACD crossovers/momentum, SMA 20/50 crosses
and trend alignment, Bollinger band touches, candlestick patterns (Doji, Hammer,
Shooting Star, Engulfing, Morning/Evening Star), and proximity to detected
support/resistance. Confidence scales with both vote agreement and total
evidence weight. Targets/stops derive from ATR at 2:1 reward/risk.
