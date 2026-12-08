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

# 2. Extension
#    chrome://extensions → enable Developer mode → Load unpacked → select extension/
```

Then visit a supported site (TradingView, Yahoo Finance, Google Finance,
Investing.com, StockCharts) — a floating signal panel appears, auto-detects the
symbol, and refreshes every 30s. Or use the toolbar popup to analyze any symbol
manually (`AAPL`, `BTC-USD`, `GC=F`, `^NSEI`, …).

## API

| Endpoint | Description |
|---|---|
| `POST /api/v1/analysis/analyze-chart` | `{symbol, timeframe?, lookbackPeriods?}` → signal. Pass `data: [OHLCV]` to analyze your own candles. |
| `GET /api/v1/signals/:symbol?limit=20` | signal history (SQLite) |
| `GET /api/v1/market-data/:symbol?timeframe=5m` | normalized OHLCV candles |
| `GET /api/v1/insight/:symbol?tf=1h` | multi-timeframe description for the Analyze page (read-only) |
| `GET /api/v1/signal-board/:symbol` | CRT engine on 5m/15m/1h/4h/1d with entry/stop/target and measured results (read-only) |
| `GET /api/v1/fno/:symbol?expiry=&strikes=10` | futures, option chain, PCR, max pain, opening OI brief (Indian F&O, via Upstox) |
| `GET /health` | health check |
| `WS /ws` | `{action:"subscribe", symbol, timeframe}` → pushed `{type:"signal"}` every 60s |

Timeframes: `5m`, `15m`, `1h`, `1d` (plus `1m`, `30m`, `1wk` on the API).

## Tiyaa as an MCP server

`backend/mcp/tiyaa-mcp.mjs` exposes Tiyaa's analysis to Claude (or any MCP client) as read-only tools:
`tiyaa_analyze`, `tiyaa_signals`, `tiyaa_fno`, `tiyaa_opening_oi_brief`, `tiyaa_candles`. It wraps a running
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
extension/          Manifest V3: contentScript overlay, popup, options, background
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
