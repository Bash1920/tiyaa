#!/usr/bin/env node
// Tiyaa as an MCP server, so Claude (or any MCP client) can use Tiyaa's
// analysis in chat: "what's the OI lean on NIFTY?", "run Tiyaa on CRUDEOIL".
//
// It is a thin, READ-ONLY wrapper over a running Tiyaa backend's HTTP API
// (default http://localhost:3000, set TIYAA_URL to change). It never stores a
// signal, never places an order, and needs no API keys.
//
// Run:  node backend/mcp/tiyaa-mcp.mjs      (stdio transport)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE = (process.env.TIYAA_URL || 'http://localhost:3000').replace(/\/$/, '');
const TIMEOUT_MS = 90_000;

const SYMBOL_HELP = 'Instrument as you would type it in Tiyaa: NIFTY, BANKNIFTY, SENSEX, NSE:RELIANCE, '
  + 'CRUDEOIL or MCX:GOLD (MCX), BTCUSD.P (Delta Exchange perpetual), BTCUSD (Binance), XAUUSD, EURUSD, AAPL.';

async function get(path) {
  const url = `${BASE}${path}`;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Tiyaa backend not reachable at ${BASE} (${e.message}). `
      + 'Start it with: cd ~/adirah-replica/backend && TIYAA_EXITS=legacy npm start');
  }
  const body = await res.json().catch(() => null);
  if (res.status === 404) {
    // A route that answers "not available" (e.g. no Groww keys) says why;
    // a bare 404 means the server predates the route.
    if (body?.reason) throw new Error(body.reason);
    throw new Error(`${path.split('?')[0]} is not on the running Tiyaa server — it is older than this MCP server; restart it.`);
  }
  if (!res.ok) throw new Error(body?.details || body?.error || `Tiyaa HTTP ${res.status}`);
  return body;
}

const enc = encodeURIComponent;
const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 1) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.message }] });
const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

const server = new McpServer(
  { name: 'tiyaa', version: '1.0.0' },
  {
    instructions:
      'Tiyaa is the user\'s own market-analysis tool (Indian indices, stocks and F&O, MCX, Delta/Binance crypto, '
      + 'forex, US stocks). Tools are read-only. Its numbers are descriptive. Its SMC engine\'s BUY/SELL calls '
      + 'come with the engine\'s MEASURED after-cost results, which have been negative on every timeframe: report '
      + 'those alongside any signal and do not present a signal as a recommendation. There is deliberately no '
      + 'combined score across timeframes; do not invent one.',
  },
);

// 1. Multi-timeframe description ------------------------------------------
server.registerTool('tiyaa_analyze', {
  title: 'Analyse an instrument (multi-timeframe)',
  description: 'Trend, momentum (RSI, MACD), volatility (ATR, Bollinger), volume, support/resistance levels and '
    + 'candlestick patterns on 15m, 1H, 1D and 1W (plus the chosen timeframe), with the 52-week range and the '
    + 'data source. Descriptive, no buy/sell call. ' + SYMBOL_HELP,
  inputSchema: {
    symbol: z.string().describe(SYMBOL_HELP),
    timeframe: z.enum(['5m', '15m', '1h', '1d', '1w']).default('1h').describe('Primary timeframe'),
  },
  annotations: READ_ONLY,
}, async ({ symbol, timeframe }) => {
  try {
    const d = await get(`/api/v1/insight/${enc(symbol)}?tf=${timeframe}`);
    for (const f of Object.values(d.frames || {})) delete f.chart;   // bar series: large, not needed in chat
    return text(d);
  } catch (e) { return fail(e); }
});

// 2. Engine signals per timeframe ----------------------------------------
server.registerTool('tiyaa_signals', {
  title: 'Engine BUY/SELL per timeframe with stop and target',
  description: 'Tiyaa\'s SMC engine (smart money concepts with candle confirmation) on 5m, 15m, 1H, 4H and 1D: BUY / SELL / no setup, entry, stop-loss, target, '
    + 'reward:risk, how long the setup stays valid, the checklist verdict, and what the engine has MEASURED on '
    + 'that timeframe after 0.10% costs (negative everywhere so far; 5m never measured). Read-only: nothing is '
    + 'stored. ' + SYMBOL_HELP,
  inputSchema: { symbol: z.string().describe(SYMBOL_HELP) },
  annotations: READ_ONLY,
}, async ({ symbol }) => {
  try { return text(await get(`/api/v1/signal-board/${enc(symbol)}`)); } catch (e) { return fail(e); }
});

// 3. Futures & options snapshot ------------------------------------------
function compactChain(d) {
  const r1 = (v) => (v == null ? null : Math.round(v * 100) / 100);
  return d.chain.map((s) => ({
    strike: s.strike,
    ce: s.CE && { ltp: s.CE.ltp, chg: r1(s.CE.change), oi: s.CE.oi, oi_chg: s.CE.oi_change, vol: s.CE.volume, iv: r1(s.CE.iv), stale: s.CE.stale || undefined },
    pe: s.PE && { ltp: s.PE.ltp, chg: r1(s.PE.change), oi: s.PE.oi, oi_chg: s.PE.oi_change, vol: s.PE.volume, iv: r1(s.PE.iv), stale: s.PE.stale || undefined },
  }));
}

server.registerTool('tiyaa_fno', {
  title: 'Futures & option chain (Indian F&O)',
  description: 'For NIFTY, BANKNIFTY, SENSEX, FINNIFTY, MIDCPNIFTY or a stock with F&O: futures (price, basis, OI, '
    + 'OI change, build-up), the option chain around ATM (LTP, OI, OI change, volume, IV), PCR, call/put OI walls, '
    + 'max pain, ATM straddle (expected move) and the opening OI brief (lean + support/resistance by OI). Data is '
    + 'the latest session\'s from Upstox; "incomplete" means some contracts could not be fetched.',
  inputSchema: {
    symbol: z.string().describe('NIFTY, BANKNIFTY, SENSEX, FINNIFTY, MIDCPNIFTY or NSE:<STOCK>'),
    expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Option expiry YYYY-MM-DD; default nearest'),
    strikes: z.number().int().min(4).max(30).default(10).describe('Strikes each side of ATM'),
  },
  annotations: READ_ONLY,
}, async ({ symbol, expiry, strikes }) => {
  try {
    const d = await get(`/api/v1/fno/${enc(symbol)}?strikes=${strikes}${expiry ? `&expiry=${expiry}` : ''}`);
    if (!d.available) return text({ symbol, available: false, reason: d.reason });
    return text({ ...d, chain: compactChain(d) });
  } catch (e) { return fail(e); }
});

// 4. Opening OI brief across several underlyings -------------------------
server.registerTool('tiyaa_opening_oi_brief', {
  title: 'Opening OI brief for several indices',
  description: 'Before the open (or during the day): for each underlying, who added more OI near the money '
    + '(put-heavy / call-heavy / balanced), support = biggest put OI below spot, resistance = biggest call OI '
    + 'above spot, PCR, max pain, ATM IV and the straddle\'s expected move. The lean is how traders conventionally '
    + 'read OI; Tiyaa has NOT measured it predicting direction.',
  inputSchema: {
    symbols: z.array(z.string()).min(1).max(6).default(['NIFTY', 'BANKNIFTY', 'SENSEX'])
      .describe('Underlyings, e.g. ["NIFTY","BANKNIFTY","SENSEX"]'),
  },
  annotations: READ_ONLY,
}, async ({ symbols }) => {
  const out = [];
  for (const s of symbols) {   // one at a time: each is ~45 Upstox requests
    try {
      const d = await get(`/api/v1/fno/${enc(s)}?strikes=10`);
      if (!d.available) { out.push({ symbol: s, available: false, reason: d.reason }); continue; }
      out.push({
        symbol: s, session: d.session, spot: d.spot, expiry: d.expiry, days_to_expiry: d.days_to_expiry,
        brief: d.brief,
        pcr: d.summary.pcr, max_pain: d.summary.max_pain, atm_iv: d.summary.atm_iv,
        expected_move: d.summary.atm_straddle, expected_move_pct: d.summary.expected_move_pct,
        near_future: d.futures[0] && { expiry: d.futures[0].expiry, ltp: d.futures[0].ltp, basis: d.futures[0].basis, buildup: d.futures[0].buildup },
        incomplete: d.incomplete,
      });
    } catch (e) { out.push({ symbol: s, error: e.message }); }
  }
  return text(out);
});

// 5. Raw candles ---------------------------------------------------------
server.registerTool('tiyaa_candles', {
  title: 'OHLCV candles',
  description: 'Completed OHLCV bars from the same feed Tiyaa uses (Groww when configured, else Upstox, for NSE/BSE; Upstox for MCX; Delta for .P '
    + 'perpetuals, Binance for crypto, Yahoo otherwise). time is epoch ms. ' + SYMBOL_HELP,
  inputSchema: {
    symbol: z.string().describe(SYMBOL_HELP),
    timeframe: z.enum(['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']).default('1h'),
    limit: z.number().int().min(1).max(500).default(100),
  },
  annotations: READ_ONLY,
}, async ({ symbol, timeframe, limit }) => {
  try { return text(await get(`/api/v1/market-data/${enc(symbol)}?timeframe=${timeframe}&limit=${limit}`)); }
  catch (e) { return fail(e); }
});

server.registerTool('tiyaa_quote', {
  title: 'Live quote (NSE/BSE)',
  description: 'Live LTP, day change, bid/ask, day range and depth for an NSE/BSE stock or index, from the '
    + "user's Groww Trade API. Only works when Groww keys are configured in Tiyaa's .env; otherwise it says so. "
    + SYMBOL_HELP,
  inputSchema: { symbol: z.string().describe(SYMBOL_HELP) },
  annotations: READ_ONLY,
}, async ({ symbol }) => {
  try { return text(await get(`/api/v1/quote/${enc(symbol)}`)); }
  catch (e) { return fail(e); }
});

await server.connect(new StdioServerTransport());
