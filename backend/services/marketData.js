// Live OHLCV from two free, keyless sources:
//   - Binance  (crypto, e.g. BTC-USD): genuinely live klines, no rate hassle
//   - Delta    (Delta Exchange India perpetuals, e.g. BTCUSD.P): free, no login
//   - Groww    (NSE/BSE, when the user's Trade API keys are in .env): live
//   - Upstox   (NSE/BSE stocks and indices, MCX): free exchange candles, no login
//   - Yahoo    (stocks/indices/futures): everything else, and the fallback
// Normalizes to {time(ms), open, high, low, close, volume}.
const db = require('./db');
const upstox = require('./upstox');
const groww = require('./groww');

// How much history to request per interval — set to Yahoo's ACTUAL ceiling for
// each one, not a conservative guess.
//
// These were previously '5d' for 15m and '1mo' for 1h, which returned 126 and
// 162 bars. Yahoo serves 1501 and 3492 for the same symbols. Every Yahoo
// instrument — NIFTY, stocks, forex, indices — was being analysed and
// backtested on a twelfth to a twentieth of the available history, which is why
// NIFTY could not be measured at all.
//
// Yahoo rejects an over-long range with a 422 rather than clamping it, so these
// are probed values, not hopeful ones: 60d is the hard limit for sub-hourly
// intervals, 730d for hourly.
const RANGE_FOR_INTERVAL = {
  '1m': '7d',                                   // 1m is capped at 7 days
  '2m': '60d', '5m': '60d', '15m': '60d', '30m': '60d', '90m': '60d',
  '60m': '2y', '1h': '2y',
  '1d': '10y', '1w': '10y', '1wk': '10y',
};

// Our timeframe -> Binance interval.
//
// '4h' was MISSING here and the lookup fell back to '15m', so every request for
// 4h data silently received 15-minute bars — including a whole backtest whose
// conclusion ("4h is the only viable timeframe") was therefore drawn from the
// wrong data entirely. A silent fallback on a data feed is not a default, it is
// a wrong answer wearing the right label. Unknown timeframes now THROW.
const BINANCE_INTERVAL = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '1h', '2h': '2h', '4h': '4h', '6h': '6h', '12h': '12h',
  '1d': '1d', '1w': '1w',
};

// Bar length in ms, imported rather than redeclared — see signalTiming for why
// a second copy is a bug rather than a convenience.
const { TF_MS } = require('./signalTiming');

// Yahoo has no 4h/6h/12h bar. Saying so beats serving 15m under a 4h label.
const YAHOO_INTERVAL = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '60m', '1d': '1d', '1w': '1wk',
};

const cache = new Map(); // key -> {at, candles}
const CACHE_TTL_MS = 15_000;

// TradingView-style symbols that neither Binance nor Yahoo resolve directly,
// mapped to a ticker one of our sources returns intraday data for.
//
// A proxy is only acceptable when its PRICES are usable, not merely when its
// shape correlates. Silver/oil still route to futures (SI=F, CL=F) because no
// keyless spot feed exists for them — the integrity monitor flags those so the
// basis is never a silent surprise. Gold has a spot-accurate option and uses it.
const SYMBOL_ALIASES = {
  // Gold: XAUUSD means SPOT gold, and that is what a TradingView XAUUSD chart
  // shows. GC=F is a dated futures contract carrying a ~1.5% premium, so
  // levels computed on it are unusable on a spot chart. Route the spot names
  // to PAXG (24/7, ~0.1% tracking) and keep the futures reachable explicitly.
  XAUUSD: 'PAXGUSDT', XAU: 'PAXGUSDT', GOLD: 'PAXGUSDT', XAUUSDT: 'PAXGUSDT',
  GOLDFUT: 'GC=F', XAUFUT: 'GC=F', GCF: 'GC=F',
  // TradingView's continuous-futures tickers (COMEX:GC1!, NYMEX:CL1! …). The
  // "1!" front-month form is not a Yahoo symbol, so without these it fell
  // through unresolved and 404'd.
  'GC1!': 'GC=F', 'SI1!': 'SI=F', 'CL1!': 'CL=F', 'BZ1!': 'BZ=F',
  'NG1!': 'NG=F', 'ES1!': '^GSPC', 'NQ1!': '^NDX', 'YM1!': '^DJI',
  // Silver/oil have no keyless spot feed — these stay on futures, and the
  // integrity monitor flags the basis so it is never silently wrong.
  XAGUSD: 'SI=F', XAG: 'SI=F', SILVER: 'SI=F',
  WTIUSD: 'CL=F', USOIL: 'CL=F', USOUSD: 'CL=F', UKOIL: 'BZ=F', UKOUSD: 'BZ=F',
  US30: '^DJI', DJI: '^DJI', US500: '^GSPC', SPX500: '^GSPC', SPX: '^GSPC',
  NAS100: '^IXIC', US100: '^IXIC', NDX: '^IXIC', US2000: '^RUT',
  EURUSD: 'EURUSD=X', GBPUSD: 'GBPUSD=X', USDJPY: 'JPY=X', USDCAD: 'CAD=X',
  AUDUSD: 'AUDUSD=X', NZDUSD: 'NZDUSD=X', USDCHF: 'CHF=X', EURGBP: 'EURGBP=X',
  // Yahoo names USD-base pairs by the quote currency alone.
  USDINR: 'INR=X', EURJPY: 'EURJPY=X', GBPJPY: 'GBPJPY=X', EURINR: 'EURINR=X', GBPINR: 'GBPINR=X',

  // --- Indian market (NSE / BSE) ---
  NIFTY: '^NSEI', NIFTY50: '^NSEI', NIFTY_50: '^NSEI', CNXNIFTY: '^NSEI', NSEI: '^NSEI',
  BANKNIFTY: '^NSEBANK', NIFTYBANK: '^NSEBANK', CNXBANK: '^NSEBANK',
  SENSEX: '^BSESN', BSESENSEX: '^BSESN',
  FINNIFTY: '^CNXFIN', NIFTYFINSERVICE: '^CNXFIN',
  NIFTYIT: '^CNXIT', CNXIT: '^CNXIT',
  MIDCPNIFTY: '^NSEMDCP50', NIFTYMIDCAP: '^NSEMDCP50',
  INDIAVIX: '^INDIAVIX',
};

// Exchange prefixes → Yahoo suffix (TradingView sends e.g. NSE:RELIANCE)
const EXCHANGE_SUFFIX = { NSE: '.NS', BSE: '.BO', MCX: '.MCX' };

// MCX commodities that have no international namesake here, so the bare name
// can mean MCX. GOLD / SILVER stay international spot (XAUUSD-style); type
// MCX:GOLD or MCX:SILVER for the MCX contracts.
const MCX_NAMES = new Set([
  'CRUDEOIL', 'CRUDEOILM', 'NATURALGAS', 'NATGASMINI', 'GOLDM', 'GOLDPETAL', 'GOLDGUINEA',
  'GOLDTEN', 'SILVERM', 'SILVERMIC', 'SILVER100', 'COPPER', 'ZINC', 'ZINCMINI', 'ALUMINIUM',
  'ALUMINI', 'LEAD', 'LEADMINI', 'NICKEL', 'MENTHAOIL', 'COTTON', 'MCXBULLDEX', 'MCXMETLDEX',
]);

// Map a TradingView-style symbol to one our data sources understand.
//   1) known alias (NIFTY -> ^NSEI, XAUUSD -> PAXGUSDT, …) — checked first so
//      NSE:NIFTY resolves to the index, not a ".NS" stock ticker
//   2) Indian exchange prefix (NSE:RELIANCE -> RELIANCE.NS, BSE:x -> x.BO)
//   3) otherwise the bare symbol with any exchange prefix stripped
function resolveSymbol(symbol) {
  const raw = String(symbol).toUpperCase();
  const m = /^([A-Z]+):(.+)$/.exec(raw);
  const exchange = m ? m[1] : null;
  const rest = m ? m[2] : raw;
  // Strip the perpetual suffix BEFORE the alias lookup. normalizeCryptoBase
  // already strips it, so BTCUSD.P worked by falling through to the crypto
  // path — but XAUUSD.P did not, because the alias table holds XAUUSD and the
  // lookup was handed "XAUUSD.P". It fell through to Yahoo and 404'd.
  //
  // Every instrument on Delta is quoted with .P, so typing what is on the chart
  // has to work for all of them, not just the ones whose base happens to look
  // like crypto.
  const key = rest.replace(/[-/]/g, '').replace(/\.(P|PERP)$/, '');

  // MCX first: MCX:GOLD is the MCX contract, not the spot-gold alias. TradingView
  // writes continuous MCX futures as CRUDEOIL1!, so drop that suffix.
  const mcxKey = key.replace(/\d!$/, '');
  if (exchange === 'MCX' || (!exchange && MCX_NAMES.has(mcxKey))) return `${mcxKey}.MCX`;

  if (SYMBOL_ALIASES[key]) return SYMBOL_ALIASES[key];
  if (exchange && EXCHANGE_SUFFIX[exchange]) return key + EXCHANGE_SUFFIX[exchange];
  return m ? m[2] : symbol;
}

const CRYPTO_BASES = new Set([
  'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK', 'MATIC',
  'DOT', 'LTC', 'TRX', 'SHIB', 'ATOM', 'UNI', 'ETC', 'XLM', 'NEAR', 'APT',
  // PAXG is gold-backed 1:1 and trades 24/7 on Binance. It is not here as a
  // crypto to trade — it is the only keyless SPOT gold feed we can reach, and
  // it tracks XAU/USD to ~0.1%. Routing XAUUSD through it means the entry /
  // target / stop we print match a spot gold chart instead of sitting ~1.5%
  // away on a futures contract. See SYMBOL_ALIASES below.
  'PAXG',
]);

// Reduce any crypto symbol form to its base ticker. Handles exchange prefixes
// (BINANCE:), perpetual suffixes (.P / .PERP / PERP), separators (BTC-USD),
// quote currencies (USD/USDT), and bare bases (BTC). Examples:
//   BTCUSD.P, BINANCE:BTCUSDT.P, BTC-USD, BTCUSDT, BTC  ->  BTC
function normalizeCryptoBase(symbol) {
  return symbol.toUpperCase()
    .replace(/^[A-Z]+:/, '')     // strip exchange prefix
    .replace(/\.(P|PERP)$/, '')  // strip perpetual suffix (.P / .PERP)
    .replace(/[-/]/g, '')        // strip separators
    .replace(/PERP$/, '')        // strip attached PERP
    .replace(/USDT?$/, '');      // strip quote currency (USD / USDT)
}

// Crypto symbols route to Binance (which quotes in USDT). Accepts any of the
// forms above; returns e.g. "BTCUSDT". Null if the base isn't recognized.
function toBinanceSymbol(symbol) {
  const base = normalizeCryptoBase(symbol);
  return CRYPTO_BASES.has(base) ? base + 'USDT' : null;
}

function isCrypto(symbol) {
  return CRYPTO_BASES.has(normalizeCryptoBase(symbol));
}

async function fetchFromBinance(symbol, timeframe, limit) {
  const bSym = toBinanceSymbol(symbol);
  const interval = BINANCE_INTERVAL[timeframe];
  if (!interval) {
    throw new Error(`unsupported timeframe "${timeframe}" — supported: ${Object.keys(BINANCE_INTERVAL).join(', ')}`);
  }
  const url = `https://api.binance.com/api/v3/klines?symbol=${bSym}&interval=${interval}&limit=${Math.min(limit, 1000)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Binance HTTP ${res.status} for ${bSym}`);
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length) throw new Error(`no Binance candles for ${bSym}`);
  // kline: [openTime, open, high, low, close, volume, closeTime, ...]
  //
  // DROP THE IN-PROGRESS BAR. Binance returns the current, still-forming candle
  // as the last element. Feeding it to the engine makes every indicator
  // repaint: SMA/RSI/MACD/ATR and the candlestick patterns all shift as the bar
  // fills, so the same setup can read one verdict early in the bar and another
  // later with no new information. Observed live on ETH 1h with SMA20 and SMA50
  // 0.02 apart — the partial bar alone decided which way the trend check read.
  //
  // It also makes live behaviour match the evidence. Every backtest replayed
  // CLOSED candles, so the measured expectancy describes this version, not the
  // repainting one that was actually shipped.
  const now = Date.now();
  const closed = rows.filter((r) => r[6] <= now);
  // Never return empty: if the venue only handed back a forming bar, a stale
  // candle beats no signal at all, and the caller's own freshness check covers it.
  const usable = closed.length ? closed : rows;
  return usable.map((r) => ({
    time: r[0],
    open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5],
  }));
}

// Delta Exchange India perpetuals. TradingView spells them DELTAIN:BTCUSD.P
// and Delta itself quotes them as BTCUSD.P, so a ".P" symbol (with no other
// exchange named) or a DELTA prefix means Delta. Its price sits a few tenths
// of a percent from Binance's, which is enough to put levels in the wrong
// place on a Delta chart — so these read Delta's own candles.
const DELTA_INTERVALS = new Set(['1m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '1d', '1w']);
function deltaProduct(symbol) {
  const raw = String(symbol).toUpperCase().replace(/[-/]/g, '');
  const m = /^(?:(DELTA|DELTAIN|DELTAEX):)?([A-Z0-9]+?)(USDT|USD)?(\.P|\.PERP)?$/.exec(raw);
  if (!m || /^[A-Z]+:/.test(raw) && !m[1]) return null;
  if (!m[1] && !m[4]) return null;              // plain BTCUSD stays on Binance
  return `${m[2]}USD`;
}

async function fetchFromDelta(product, timeframe, limit) {
  if (!DELTA_INTERVALS.has(timeframe)) throw new Error(`Delta has no "${timeframe}" bar`);
  const barMs = TF_MS[timeframe];
  const end = Math.floor(Date.now() / 1000);
  const start = end - Math.ceil(((limit + 5) * barMs) / 1000);
  const url = `https://api.india.delta.exchange/v2/history/candles?resolution=${timeframe}` +
    `&symbol=${encodeURIComponent(product)}&start=${start}&end=${end}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) throw new Error(`Delta HTTP ${res.status} for ${product}`);
  const rows = (body.result || []).slice().sort((a, b) => a.time - b.time);
  if (!rows.length) throw new Error(`no Delta candles for ${product}`);
  const candles = rows.map((r) => ({
    time: r.time * 1000, open: +r.open, high: +r.high, low: +r.low, close: +r.close, volume: +r.volume || 0,
  }));
  // Drop the forming bar, as for every other feed.
  const now = Date.now();
  const done = candles.filter((c) => c.time + barMs <= now);
  return done.length ? done : candles;
}

// Yahoo has no 4h bar. Build it from hourly bars in UTC 4-hour buckets (the
// same way the Strategy Lab does), dropping the bucket that is still forming.
async function fourHourFromYahoo(symbol, limit) {
  const hourly = await fetchFromYahoo(symbol, '1h', limit * 4);
  const H4 = 4 * 3600_000;
  const out = [];
  for (const c of hourly) {
    const t = Math.floor(c.time / H4) * H4;
    const last = out.at(-1);
    if (last && last.time === t) {
      last.high = Math.max(last.high, c.high);
      last.low = Math.min(last.low, c.low);
      last.close = c.close;
      last.volume += c.volume;
    } else {
      out.push({ ...c, time: t });
    }
  }
  const now = Date.now();
  const done = out.filter((c) => c.time + H4 <= now);
  return (done.length ? done : out).slice(-limit);
}

async function fetchFromYahoo(symbol, timeframe, limit) {
  if (timeframe === '4h') return fourHourFromYahoo(symbol, limit);
  const interval = YAHOO_INTERVAL[timeframe];
  if (!interval) {
    throw new Error(`Yahoo has no "${timeframe}" bar for ${symbol} — supported: ${Object.keys(YAHOO_INTERVAL).join(', ')}`);
  }
  const range = RANGE_FOR_INTERVAL[timeframe] || '5d';
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=${interval}&range=${range}&includePrePost=false`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  });
  if (!res.ok) throw new Error(`Yahoo Finance HTTP ${res.status} for ${symbol}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result) {
    throw new Error(`Yahoo Finance: ${json?.chart?.error?.description || 'no chart data'}`);
  }
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const candles = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null) continue;
    candles.push({
      time: ts[i] * 1000,
      open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i],
      volume: q.volume?.[i] || 0,
    });
  }
  if (!candles.length) throw new Error(`no candles for ${symbol} (${interval})`);

  // Same in-progress-bar problem as Binance, one step harder: Yahoo timestamps
  // are bar OPEN times with no close time, so derive it from the interval.
  // Yahoo's last bucket is the live one whenever the market is open.
  const barMs = TF_MS[timeframe];
  if (barMs) {
    const nowMs = Date.now();
    const done = candles.filter((c) => c.time + barMs <= nowMs);
    if (done.length) return done;
  }
  return candles;
}

// Which feed serves a resolved symbol first. Indian instruments go to Upstox
// (free, no login) unless INDIA_DATA=yahoo; Yahoo stays the fallback.
function primarySource(resolved, symbol = null) {
  if (symbol && deltaProduct(symbol)) return 'delta';
  if (isCrypto(resolved)) return 'binance';
  if (groww.enabled() && groww.covers(resolved)) return 'groww';
  if (upstox.enabled() && upstox.isIndian(resolved)) return 'upstox';
  return 'yahoo';
}

// Like fetchCandles, but also says which feed actually answered — after a
// fallback that is not the primary one, and the dashboard should show it.
async function fetchCandlesWithSource(symbol, timeframe = '1h', limit = 200) {
  const resolved = resolveSymbol(symbol);
  const primary = primarySource(resolved, symbol);
  const fallbacks = primary === 'delta' ? ['binance', 'yahoo']
    : primary === 'groww' ? (upstox.enabled() ? ['upstox', 'yahoo'] : ['yahoo'])
    : primary === 'yahoo' ? [] : ['yahoo'];
  const keyFor = (src) => `${src}:${src === 'delta' ? deltaProduct(symbol) : resolved}:${timeframe}`;

  for (const src of [primary, ...fallbacks]) {
    const hit = cache.get(keyFor(src));
    // Only a fetch at least as large as this request may answer it: a cached
    // 300-bar read must not be returned for a 1000-bar request.
    if (hit && Date.now() - hit.at < CACHE_TTL_MS && (hit.n || hit.candles.length) >= limit) {
      return { candles: hit.candles.slice(-limit), source: src };
    }
  }

  // Always fetch a generous set so a small request can't cache-poison a later
  // larger one (the rules engine needs ~200 candles regardless of the caller).
  const fetchN = Math.max(limit, 300);
  const fetchers = {
    delta: () => fetchFromDelta(deltaProduct(symbol), timeframe, fetchN),
    binance: () => fetchFromBinance(resolved, timeframe, fetchN),
    groww: () => groww.fetchCandles(resolved, timeframe, fetchN),
    upstox: () => upstox.fetchCandles(resolved, timeframe, fetchN),
    yahoo: () => fetchFromYahoo(resolved, timeframe, fetchN),
  };
  // Delta or Binance unreachable, or Upstox refusing: fall back down the list.
  let candles;
  let source;
  let lastErr;
  for (const src of [primary, ...fallbacks]) {
    try {
      candles = await fetchers[src]();
      source = src;
      break;
    } catch (e) {
      lastErr = e;
      if (src !== 'yahoo') console.warn(`${src} failed for ${symbol} ${timeframe}: ${e.message}`);
    }
  }
  if (!candles) throw lastErr;

  cache.set(keyFor(source), { at: Date.now(), candles, n: fetchN });
  try { db.storeCandles(symbol, timeframe, candles, source); } catch (e) {
    console.error('candle store failed:', e.message);
  }
  return { candles: candles.slice(-limit), source };
}

async function fetchCandles(symbol, timeframe = '1h', limit = 200) {
  return (await fetchCandlesWithSource(symbol, timeframe, limit)).candles;
}

async function fetchQuoteMeta(symbol) {
  const candles = await fetchCandles(symbol, '5m', 2);
  return { symbol, last: candles.at(-1)?.close ?? null, time: candles.at(-1)?.time ?? null };
}

// One instrument, one name. TradingView hands us the same asset spelled a
// dozen ways (BTCUSD.P, BTC-USD, DELTAIN:BTCUSD.P, BINANCE:BTCUSDT), and if we
// store each spelling separately the consequences are silent but real: the
// win/loss record splits across buckets, the one-signal-per-candle dedupe stops
// seeing collisions across spellings, and history lookups miss. Canonicalising
// at the boundary keeps a single identity per instrument.
const PREFERRED_NAME = {
  PAXGUSDT: 'XAUUSD',     // spot gold — show the name the user trades under
  'GC=F': 'GOLDFUT', 'SI=F': 'XAGUSD', 'CL=F': 'USOIL', 'BZ=F': 'UKOIL',
  '^NSEI': 'NIFTY', '^NSEBANK': 'BANKNIFTY', '^BSESN': 'SENSEX',
  '^CNXFIN': 'FINNIFTY', '^CNXIT': 'NIFTYIT', '^NSEMDCP50': 'MIDCPNIFTY',
  '^INDIAVIX': 'INDIAVIX',
  '^DJI': 'US30', '^GSPC': 'US500', '^IXIC': 'NAS100', '^RUT': 'US2000',
  'EURUSD=X': 'EURUSD', 'GBPUSD=X': 'GBPUSD', 'JPY=X': 'USDJPY',
  'CAD=X': 'USDCAD', 'AUDUSD=X': 'AUDUSD', 'NZDUSD=X': 'NZDUSD',
  'CHF=X': 'USDCHF', 'EURGBP=X': 'EURGBP',
};

function canonicalSymbol(symbol) {
  const resolved = resolveSymbol(symbol);
  if (isCrypto(resolved)) {
    const base = normalizeCryptoBase(resolved);
    // PAXG is our gold feed, not a coin the user thinks of as crypto.
    return PREFERRED_NAME[base + 'USDT'] || `${base}-USD`;
  }
  const key = String(resolved).toUpperCase();
  return PREFERRED_NAME[key] || key;
}

module.exports = {
  fetchCandles, fetchCandlesWithSource, primarySource, fetchQuoteMeta,
  isCrypto, resolveSymbol, canonicalSymbol,
};
