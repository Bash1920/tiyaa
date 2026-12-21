# Tiyaa — a local market-analysis assistant

Tiyaa reads the instrument on your chart and gives you the day's levels, a trade plan for the
direction you choose, and how plans like it have actually worked out. It runs on your own machine,
is **read-only** (it never places orders) and every number it shows is measured, not assumed.

It is not a signal service: no direction it computes has yet shown an edge after costs, so the
direction is yours and Tiyaa supplies levels, plans and their measured record.

```
Chrome side panel ──► Web UI (Flask, :5055) ──► Backend (Node, :3000) ──► Groww · Upstox · Binance · Delta · Yahoo
  follows your chart    sentiment, planner,       candles, option chains,
                        confirmation, replay,      quotes, multi-timeframe
                        Strategy Lab               read (ml/insight.py)
Claude (MCP) ──────────────────────────────────► Backend
```

## Quick start

```bash
cd ~/"Tiyaa MCP"/backend && npm install            # once
cd ~/"Tiyaa MCP"/webui && python3.12 -m venv venv && venv/bin/pip install -r requirements.txt   # once
cd ~/"Tiyaa MCP" && ./start.sh                     # both servers in the background, logs in logs/
cd ~/"Tiyaa MCP" && ./start.sh status              # what is running
cd ~/"Tiyaa MCP" && ./stop.sh                      # stop both
cd ~/"Tiyaa MCP" && scripts/autostart.sh install   # optional: start at login and restart a stopped server (uninstall to remove)
cd ~/"Tiyaa MCP"/webui && PYTHONPATH=. venv/bin/python -m unittest discover -s tests   # tests
```

`start.sh` also keeps the Mac from idle-sleeping while the web UI runs (a closed lid still sleeps it):
the web UI saves option chains in market hours and re-tests once a day, and missed days are lost.
The login item runs `scripts/watch.sh`, which checks every minute and restarts a server that stopped.
**Health:** `localhost:5055/api/status` checks the servers, today's option-chain snapshots (expected vs
saved), the daily re-test, the stored history, your costs, the login item and keep-awake; the side
panel shows a red box when data is being lost and an amber line for things to check.
The servers can still be run by hand: `backend && npm start`, `webui && venv/bin/python app.py`.

**Costs** (fees + spread + slippage, round trip) are one setting for the whole system, by market
(crypto, forex, spot gold, NSE/BSE, MCX): set your real ones at the top of the Strategy Lab page
(saved to `webui/costs.json`, git-ignored). **Exchange holidays** are read from the data: 20 minutes
into the session the day's first NIFTY (or CRUDEOIL) bars must exist, so no holiday list is kept.

Extension: `chrome://extensions` → Developer mode → **Load unpacked** → `extension/` (or the copy in
`dist/tiyaa-extension`). `TIYAA_URL` (default `http://localhost:3000`) and `TIYAA_UI_PORT` (default
`5055`) override the defaults. Keys are optional; see `backend/.env.example`.

## The side panel

Click the Tiyaa icon. The panel reads the chart in the active tab on **any site**: it asks the chart
itself for its ticker and interval, which works on every site built on TradingView's charting library
(TradingView, Groww, Dhan, Kite, Upstox, Fyers, Angel One, Delta, Binance and most forex brokers), and
falls back to the tab's address and title elsewhere (HeatCharting: `/chart/XAUUSDT`, with the interval read from its selected button; only BTC, ETH, SOL, BNB, XRP, DOGE, ADA, AVAX, LINK, DOT, LTC, TRX and gold against USDT are read there, other pairs show as not covered), then to the instrument name shown at the top of the page (`extension/probe.js`). It checks every 2 seconds,
so changing the symbol or interval inside the chart is picked up. Option and futures charts use the
underlying. Typing another symbol pins the panel (📌); click 📌 to follow the chart again.

One screen, nothing else: the instrument and its price, the **market direction** (the sentiment lean),
and, for the chart's timeframe only (5m, 15m, 1h, 4h or daily: the nearest one if the chart's is another, or pick it in the panel), the TWS Scalping signal (BUY / SELL on the bar just closed, otherwise
the side it is on and since when), **entry**, **stop** (the TWS line) and **target** (2R from the entry, or the
sentiment's range edge if it comes first). Everything else (sentiment readings, trend map, planner, F&O, tests, the TWS live record)
is in the web UI at localhost:5055.

The extension needs permission to read all sites (to find the chart); it sends only the symbol to your
local Tiyaa and nothing anywhere else.

**TWS Scalping** (`webui/lab/utbot.py`, `webui/tws/`): the trader's UT Bot indicator (key 1, ATR 10)
ported line for line from its Pine script, on completed bars of the chart's own feed (NSE 1h and 4h
built from 15m bars starting 09:15, as TradingView draws them). While the web UI runs, every 5m, 15m and
1h signal is logged to `webui/tws/signals.jsonl` (git-ignored) for NIFTY and BANKNIFTY in the NSE
session and for any instrument opened in the panel, with the sentiment lean at that moment, and scored
by the Strategy Lab's rules in R after costs. Routes: `/tws/api/<symbol>` (signals, past-data result),
`/tws/api/<symbol>/live` (the live paper record). Also a Strategy Lab strategy, "TWS Scalping (UT Bot)".
Measured on past data it loses after costs on 5m, 15m and 1h on every market tested.

**Option-chain history** (git-ignored, `webui/sentiment/chains/NIFTY-2026-12.jsonl` and so on): while the
web UI runs, every 15 minutes of the NSE session (09:15-15:30 IST) it saves NIFTY's and BANKNIFTY's
option chain (every strike's LTP, OI, OI change, IV, volume), futures, PCR, walls, straddle and India VIX,
about 0.2 MB a day each (`webui/sentiment/chains.py`). Past chains are not available for free anywhere,
so this is what will let the option-chain readings be replayed and tested after 20-30 trading days.
`/sentiment/api/chains/status` shows how much is saved. Keep the web UI running in market hours.

**Trend map and morning watchlist** (Sentiment tab, `webui/sentiment/trend.py`): for the open instrument,
the direction on 15m, 1h, 4h, daily and weekly bars, each with its last completed bar's range, where
price sits in it, and how often that direction was followed by a next bar closing the same way on the
instrument's own history. Up = close above the 20-bar average, the 20 above the 50, and the 20 rising;
Down the mirror; otherwise Sideways. Completed bars only. Also the previous day's and week's high, low and
close, and NSE's 09:15-09:30 opening range. It describes what each timeframe has done, not a forecast, and
the timeframes are not added into one score. The watchlist shows the same directions for several
instruments at once (default NIFTY, BANKNIFTY, BTCUSD, XAUUSD, EURUSD, CRUDEOIL; "edit" to change, saved
in the extension). Routes: `/sentiment/api/<symbol>/trend`, `/sentiment/api/watchlist?symbols=A,B`.
Before 09:15 IST the Indian rows use the last completed session; GIFT Nifty and overnight cues are not
included. MCX daily history is about 80 bars, so MCX has no weekly row.

**Long-history research** (`webui/research/`): `store.py` keeps free history on disk and tops it up:
Binance BTC and ETH since 2017, gold via PAX Gold since 2020 (15m/1h/4h/1d), BTC and ETH funding rates,
BTC open interest and long/short ratios since Sept 2020, and Upstox NIFTY, BANKNIFTY and SENSEX
15-minute bars since Jan 2022 (the Lab uses these for those indices: years instead of 60 days).
The panel's confirmation and lean replay use years for BTC, gold, NIFTY, BANKNIFTY and SENSEX
(rebuilt daily) and the last 60 days for everything else. `tests.py` re-runs fixed ideas
on it: each idea's variants are fixed in advance, the best is chosen on the earlier 70% of the time and
judged only on the later 30%, against 300 coin flips, and re-checked on a second market (ETH; Yahoo gold
futures). While the web UI runs it updates the data and re-tests once a day. Results:
`/research/api/results`, and in the panel's Lean card for BTC and gold. Data is git-ignored
(`webui/research/data/`). First download: `cd webui && PYTHONPATH=. venv/bin/python -m research.store`.

**Logs** (git-ignored): `webui/sentiment/log.jsonl` (snapshots, at most every 15 minutes in market
hours; NIFTY and BANKNIFTY in the background) and `webui/sentiment/plans.jsonl` (every plan you open
in market hours, and the sentiment call). Both are keyed by one name per instrument, so `GOLDM`,
`MCX:GOLDM` and `GOLDM1!` share a record. Plans are scored on the candles that follow: target 1 or
stop first (a candle touching both counts as the stop), else marked to the session close, net of costs.

## Web UI pages

`http://localhost:5055`: **India Live** (index quotes, opening OI brief), **F&O** (futures, option
chain, OI chart) and **Strategy Lab** (with the costs setting). Sentiment, the planner, the trend map
and the watchlist are in the side panel. (The Analyze page, its unmeasured candlestick patterns and the
web Sentiment page were removed on 9 Dec 2026: the panel and the trend map cover them.)

### Strategy Lab

`webui/lab/` backtests strategy files on any instrument: entry at the next bar's open, a bar touching
stop and target counts as the loss, costs per market (crypto 0.10%, forex 0.02%, other 0.05% round trip;
override in the page). Every run is checked on the most recent 30% of the history and against a coin
flip with the same exits, and logged to `webui/lab/runs.jsonl`. Strategies are Python files in
`webui/lab/strategies/`: copy `_template.py`, edit `signals()`, press **Reload strategies**. Included:
Donchian breakout, EMA trend, RSI-2 pullback, Bollinger re-entry, London breakout, NSE opening-range
breakout (tested 9 Dec 2026 and not shown to work; see DEVELOPMENT.md). Each test has a
**test summary** (`webui/lab/summary.py`); **AI write-up** rewords it with Groq if `GROQ_API_KEY` is in
`backend/.env`, flagging any number not in the test.

### Price alerts (Delta Exchange India)

`http://localhost:5055/alerts`: "BTCUSD rises to / falls to a level", once or every time, on Delta Exchange
India's traded prices (public API, no key). `webui/pricealerts/watcher.py` reads each watched market's last
50 trades every 2 seconds and uses the highest and lowest since the last read, so spikes between reads count;
if trades were missed, Delta's 1-minute candles fill the gap. Each alert is checked against Binance's USDT
perpetual (marked CHECK if Binance stayed more than 0.3% short), carries the trend map, and arrives as a
macOS notification. Measured 21 Dec 2026: Delta and Binance BTC perpetuals agree to a median 0.001% on 5m
candles; 13 of 2,015 candles differed by more than 0.1%, all fast spikes. Works only while the web UI runs.
Rules: `webui/pricealerts/rules.json`; history: `fired.jsonl` (both git-ignored). Read-only.

### Delta trading (demo now; live locked)

`http://localhost:5055/delta` places orders on your Delta Exchange India account. Keys go in
`backend/.env` as `DELTA_DEMO_API_KEY` / `DELTA_DEMO_API_SECRET` (and later `DELTA_LIVE_...`), which you
fill in yourself; Tiyaa never prints them.

- **Order ticket:** market, buy or sell, stop-loss (required), target, and the dollars you accept to lose
  at the stop. Tiyaa works out the size (fees both ways included, 0.059% a side) and shrinks it to fit
  your size limit. Each order is a market order with its stop-loss and target attached on Delta (a
  bracket), so they work with this Mac off. If Delta does not show the stop within 4 seconds of the fill,
  Tiyaa closes the position.
- **Limits** (per account, on the page): loss per trade, size per trade, loss per day, trades per day,
  leverage, open positions, allowed markets. One position per market. The day starts 05:30 IST.
- **Kill switch:** cancels every open order, closes every position, and blocks new orders until Resume.
- **Automatic trading:** runs a Strategy Lab strategy on Delta's 1h candles through the same limits, but
  can be switched on only for a strategy whose long-history test says "passes". None has yet.
- **Live is locked** in code (`LIVE_LOCKED` in `webui/delta/engine.py`) until a strategy has passed the test
  and four weeks on demo.
- Every decision is logged to `webui/delta/orders.jsonl`; limits are in `webui/delta/settings.json`
  (both git-ignored). Order routes accept only JSON from Tiyaa's own page.

### Strategy Builder (make, upload or import a strategy; test it on six markets)

Open **Builder** in the web UI (`/builder`):

- **Build with rules**: no code. Compare price, EMA, SMA, RSI, ATR, volume, highest/lowest, previous-day levels or VWAP (above, below, crosses), add a daily-trend rule, hours in IST, weekdays only, one trade a day, a stop (x ATR or %), a target (x risk) and a time exit. It shows the strategy in words as you go.
- **Upload Python**: a file with `PARAMS` and `signals(df, p)` (the Strategy Lab template). It runs in a separate process on BTC history first and is refused if it fails, puts stops on the wrong side, or looks ahead. **It runs with Tiyaa's full access to the Mac: only upload code you wrote or trust.**
- **Import Pine Script**: converts a TradingView strategy (inputs, ta.* indicators, if-blocks, strategy.entry / close / exit) into a Tiyaa strategy and names, by line, anything it cannot convert (var, :=, loops, request.security).
- **My strategies → Test on six markets**: the same rules on BTC, ETH, SOL, XRP and gold (PAXG history for XAUT and PAXG), judged only on the most recent 30% of history, against 300 coin-flip runs. These are past results, not forecasts.

On the Delta page, **Follow a strategy** runs any strategy once per completed bar on its own timeframe:
- **trade automatically**: only on markets where it passed, plus a second market; on demo any strategy can run as a labelled **trial**;
- **alert me with a ticket**: a Mac notification plus a ticket under "Signals waiting for you" to Place or Dismiss (it expires after the next bar).

**Results by strategy** rebuilds every complete trade from Delta's own fills (entry, exit, fees, net P&L), grouped by who opened it. The runner works only while the web UI runs and the Mac is awake.

## Backend API (read-only)

| Endpoint | Description |
|---|---|
| `GET /api/v1/market-data/:symbol?timeframe=5m&limit=200` | OHLCV candles (up to 1000) |
| `GET /api/v1/insight/:symbol?tf=1h` | multi-timeframe read: trend, momentum, volatility, levels |
| `GET /api/v1/fno/:symbol?expiry=&strikes=10` | futures, option chain, PCR, max pain, opening OI brief |
| `GET /api/v1/quote/:symbol` · `/api/v1/quote/status` | live NSE/BSE quote from Groww; whether Groww is signed in |
| `GET /health` | health check |

## Live Indian data from Groww (optional)

With a Groww Trade API subscription, NSE/BSE candles, quotes and a live option chain come from Groww;
without keys, Upstox and Yahoo serve instead, and any Groww failure falls back to them. MCX stays on
Upstox. Tiyaa only calls Groww's market-data endpoints.

1. At groww.in/trade-api/api-keys choose **Generate TOTP token**; keep the token and the TOTP secret.
2. Add both to `backend/.env` yourself: `GROWW_API_KEY=…` and `GROWW_TOTP_SECRET=…`.
3. Restart the backend and open `http://localhost:3000/api/v1/quote/status`: `token_ok: true` means it
   signed in. The token expires at 06:00 IST daily and Tiyaa renews it.

`INDIA_DATA=upstox` turns Groww off without removing the keys.

## Tiyaa as an MCP server

`backend/mcp/tiyaa-mcp.mjs` gives Claude (or any MCP client) read-only tools over the backend:
`tiyaa_analyze`, `tiyaa_fno`, `tiyaa_opening_oi_brief`, `tiyaa_candles`, `tiyaa_quote`. Register it once:

```bash
claude mcp add --scope user tiyaa -- node ~/"Tiyaa MCP"/backend/mcp/tiyaa-mcp.mjs
```

The backend must be running for the tools to answer.

## Layout

```
backend/        Express API: routes/, services/ (marketData, fno, groww, upstox, db), mcp/
ml/             Python read used by /insight: insight.py, indicators.py, patterns.py (levels)
webui/          Flask UI: sentiment/ (service, plan, confirm, tracker, trend, chains), lab/,
                research/ (store, tests), tests/, templates/, static/
start.sh stop.sh scripts/autostart.sh   run it
extension/      Chrome side panel (Manifest V3)
dist/           packaged extension (git-ignored)
```

`DEVELOPMENT.md` records what was measured, tried and removed.
