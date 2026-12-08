// Indian market candles from Upstox — free, and no login needed.
//
// Upstox's historical and intraday candle endpoints answer without an access
// token (checked 7 Dec 2026). The data comes from the exchange feed Upstox
// itself trades on, so NSE/BSE stocks and indices (NIFTY, BANKNIFTY, SENSEX …)
// get exchange candles instead of Yahoo's.
//
// marketData.js calls this first for Indian symbols and falls back to Yahoo on
// any error, so if Upstox ever starts demanding a token nothing breaks: the
// dashboard just shows "yahoo" as the source again.
//
// Set INDIA_DATA=yahoo to switch this off.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { TF_MS } = require('./signalTiming');

const BASE = 'https://api.upstox.com/v3/historical-candle';
const INSTRUMENTS_URL = (ex) =>
  `https://assets.upstox.com/market-quote/instruments/exchange/${ex}.json.gz`;
const INSTRUMENTS_FILE = path.join(__dirname, '..', 'upstox-instruments.json');
const INSTRUMENTS_MAX_AGE_MS = 24 * 3600_000;

// Yahoo index tickers (what resolveSymbol produces) -> Upstox instrument keys.
// Fixed names, so no instrument download is needed for the indices.
const INDEX_KEYS = {
  '^NSEI': 'NSE_INDEX|Nifty 50',
  '^NSEBANK': 'NSE_INDEX|Nifty Bank',
  '^CNXFIN': 'NSE_INDEX|Nifty Fin Service',
  '^CNXIT': 'NSE_INDEX|Nifty IT',
  '^NSEMDCP50': 'NSE_INDEX|Nifty Midcap 50',
  '^INDIAVIX': 'NSE_INDEX|India VIX',
  '^BSESN': 'BSE_INDEX|SENSEX',
};

// Our timeframe -> Upstox unit/interval. Upstox serves all of these natively,
// including 4h and weekly, which Yahoo cannot do for Indian symbols.
const TF_UNIT = {
  '1m': ['minutes', 1], '5m': ['minutes', 5], '15m': ['minutes', 15],
  '30m': ['minutes', 30], '1h': ['hours', 1], '2h': ['hours', 2],
  '4h': ['hours', 4], '1d': ['days', 1], '1w': ['weeks', 1],
};

// Longest date range Upstox accepts in one request (probed: 1–15 min allows a
// month, longer intraday bars a quarter; a wider range is a UDAPI1148 error).
function windowDays(unit, n) {
  if (unit === 'minutes') return n <= 15 ? 28 : 88;
  if (unit === 'hours') return 88;
  return 3650;
}

const status = { lastOkAt: null, lastError: null, lastErrorAt: null };

function enabled() {
  return (process.env.INDIA_DATA || 'upstox').toLowerCase() !== 'yahoo';
}

// ---------------------------------------------------------------- instruments

let instruments = null;   // { eq: Map "NSE:RELIANCE" -> key, fo: [row, ...] }
let loading = null;

// F&O row, kept compact because there are ~45k of them:
//   [underlying, exchange, type (FUT|CE|PE), expiryMs, strike, lotSize, key]
// Only index and stock derivatives; currency and commodity contracts are left out.
async function downloadInstruments() {
  const eq = {};
  const fo = [];
  for (const ex of ['NSE', 'BSE', 'MCX']) {
    const res = await fetch(INSTRUMENTS_URL(ex));
    if (!res.ok) throw new Error(`Upstox instrument list HTTP ${res.status}`);
    const rows = JSON.parse(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())));
    for (const r of rows) {
      if (!r.instrument_key) continue;
      if (r.segment === `${ex}_EQ` && r.trading_symbol) {
        const k = `${ex}:${r.trading_symbol.toUpperCase()}`;
        // NSE lists the same symbol in several series; the EQ series is the
        // one that trades normally and matches Yahoo's .NS ticker.
        if (eq[k] && ex === 'NSE' && r.instrument_type !== 'EQ') continue;
        eq[k] = r.instrument_key;
      } else if (ex === 'MCX' && r.segment === 'MCX_FO' && r.instrument_type === 'FUT' && r.underlying_symbol) {
        // MCX commodity futures (crude, gold, silver, natural gas …); options left out.
        fo.push([r.underlying_symbol.toUpperCase(), 'MCX', 'FUT', r.expiry, 0, r.lot_size || 1, r.instrument_key]);
      } else if (r.segment === `${ex}_FO` && ['INDEX', 'EQUITY'].includes(r.underlying_type)
                 && ['FUT', 'CE', 'PE'].includes(r.instrument_type) && r.underlying_symbol) {
        fo.push([r.underlying_symbol.toUpperCase(), ex, r.instrument_type, r.expiry,
          r.strike_price || 0, r.lot_size || 1, r.instrument_key]);
      }
    }
  }
  return { v: 3, eq, fo };
}

function readInstrumentFile() {
  const j = JSON.parse(fs.readFileSync(INSTRUMENTS_FILE, 'utf8'));
  if (j.v !== 3) throw new Error('old instrument cache format');
  return { eq: new Map(Object.entries(j.eq)), fo: j.fo };
}

async function loadInstruments() {
  if (instruments) return instruments;
  if (loading) return loading;
  loading = (async () => {
    try {
      const st = fs.statSync(INSTRUMENTS_FILE);
      if (Date.now() - st.mtimeMs < INSTRUMENTS_MAX_AGE_MS) {
        instruments = readInstrumentFile();
        instruments.loadedAt = st.mtimeMs;
        return instruments;
      }
    } catch { /* no cache yet, or old format */ }
    try {
      const fresh = await downloadInstruments();
      fs.writeFileSync(INSTRUMENTS_FILE, JSON.stringify(fresh));
      instruments = { eq: new Map(Object.entries(fresh.eq)), fo: fresh.fo, loadedAt: Date.now() };
    } catch (e) {
      // A stale list beats none: listings change slowly.
      try { instruments = readInstrumentFile(); } catch { throw e; }
    }
    return instruments;
  })().finally(() => { loading = null; });
  return loading;
}

// Drop the in-memory list once a day so new expiries appear without a restart.
async function freshInstruments() {
  if (instruments && Date.now() - (instruments.loadedAt || 0) > INSTRUMENTS_MAX_AGE_MS) instruments = null;
  return loadInstruments();
}

// Yahoo-style resolved symbol (^NSEI, RELIANCE.NS, RELIANCE.BO) -> Upstox key,
// or null when the symbol is not an Indian instrument we know.
async function instrumentKey(resolved) {
  const s = String(resolved).toUpperCase();
  if (INDEX_KEYS[s]) return INDEX_KEYS[s];
  const mcx = /^(.+)\.MCX$/.exec(s);
  if (mcx) {
    // MCX trades futures, not spot: use the nearest contract that has not
    // expired. History therefore covers that contract's life only.
    const { fo } = await freshInstruments();
    const now = Date.now();
    const near = fo.filter((r) => r[1] === 'MCX' && r[0] === mcx[1] && r[3] > now)
      .sort((a, b) => a[3] - b[3])[0];
    return near ? near[6] : null;
  }
  const m = /^(.+)\.(NS|BO)$/.exec(s);
  if (!m) return null;
  const { eq } = await freshInstruments();
  return eq.get(`${m[2] === 'NS' ? 'NSE' : 'BSE'}:${m[1]}`) || null;
}

function isIndian(resolved) {
  const s = String(resolved).toUpperCase();
  return Boolean(INDEX_KEYS[s]) || /\.(NS|BO|MCX)$/.test(s);
}

// --------------------------------------------------------------------- candles

const ymd = (ms) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 10); // IST date

// Upstox allows 50 requests/s but also 500/min and 2,000 per 30 min, and an
// option chain is dozens of requests. Space them out (~8/s) and back off on
// HTTP 429 instead of returning a chain with holes in it.
const GAP_MS = 125;
let nextSlot = 0;
async function slot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

// After a 429 that a retry does not clear, Upstox's longer windows (per
// minute / per 30 min) are exhausted. Fail fast for a minute instead of
// queueing dozens of slow retries; callers fall back (candles -> Yahoo) or
// flag the data as incomplete (option chain).
let coolUntil = 0;
async function getJson(url, attempt = 0) {
  if (Date.now() < coolUntil) {
    const e = new Error('Upstox rate limit — cooling down');
    e.httpStatus = 429;
    throw e;
  }
  await slot();
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (res.status === 429) {
    if (attempt < 1) {
      await new Promise((r) => setTimeout(r, 1500));
      return getJson(url, attempt + 1);
    }
    coolUntil = Date.now() + 60_000;
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || body?.status !== 'success') {
    const err = body?.errors?.[0];
    const msg = err ? `${err.errorCode || err.error_code}: ${err.message}` : `HTTP ${res.status}`;
    const e = new Error(`Upstox ${msg}`);
    e.httpStatus = res.status;
    throw e;
  }
  return body.data?.candles || [];
}

// Upstox candle: [isoTime, open, high, low, close, volume, oi], newest first.
// Daily bars are stamped at midnight IST; Yahoo stamps them at the
// 09:15 session open. Shift to Yahoo's convention so the same day has the same
// timestamp whichever feed served it (the candle store and dedupe key on it).
const SESSION_OPEN_MS = (9 * 60 + 15) * 60_000;
const toCandle = (r, daily) => ({
  time: Date.parse(r[0]) + (daily ? SESSION_OPEN_MS : 0),
  open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] || 0,
});

async function fetchCandles(resolved, timeframe, limit) {
  const tu = TF_UNIT[timeframe];
  if (!tu) throw new Error(`Upstox has no "${timeframe}" bar`);
  const key = await instrumentKey(resolved);
  if (!key) throw new Error(`no Upstox instrument for ${resolved}`);
  const [unit, n] = tu;
  const daily = unit === 'days';   // Yahoo stamps weeks at Monday 00:00 IST, like Upstox
  const enc = encodeURIComponent(key);

  try {
    const byTime = new Map();
    // Today's bars come only from the intraday endpoint.
    const today = await getJson(`${BASE}/intraday/${enc}/${unit}/${n}`).catch(() => []);
    for (const r of today) { const c = toCandle(r, daily); byTime.set(c.time, c); }

    // Earlier bars, newest window first, until we have enough.
    const span = windowDays(unit, n) * 86400_000;
    let to = Date.now();
    for (let i = 0; i < 8 && byTime.size < limit; i++) {
      const from = to - span;
      const rows = await getJson(`${BASE}/${enc}/${unit}/${n}/${ymd(to)}/${ymd(from)}`);
      for (const r of rows) {
        const c = toCandle(r, daily);
        if (!byTime.has(c.time)) byTime.set(c.time, c);
      }
      if (!rows.length && i > 0) break;   // ran past the start of the data
      to = from - 86400_000;
    }

    let candles = [...byTime.values()].sort((a, b) => a.time - b.time);
    if (!candles.length) throw new Error(`Upstox returned no candles for ${key}`);

    // Drop the bar that is still forming, as the Binance and Yahoo paths do,
    // so indicators do not repaint inside a bar. Upstox times are bar opens.
    const barMs = TF_MS[timeframe];
    if (barMs) {
      const now = Date.now();
      const done = candles.filter((c) => c.time + barMs <= now);
      if (done.length) candles = done;
    }
    status.lastOkAt = new Date().toISOString();
    return candles.slice(-limit);
  } catch (e) {
    status.lastError = e.message;
    status.lastErrorAt = new Date().toISOString();
    throw e;
  }
}

// Latest and previous daily candle of a contract, with open interest — what an
// option chain row needs (price, change, OI, OI change, volume). Today's bar
// comes from the intraday endpoint while the market is open; earlier days are
// fixed once the day ends, so they are cached per IST date.
const pastDays = new Map();   // key -> { day, rows }
const liveDays = new Map();   // key -> { at, rows }
// OI moves slowly and a chain is ~45 contracts; at 2.5 min a refreshing page
// costs ~20 requests/min, well inside Upstox's 2,000 per 30 minutes.
const LIVE_TTL_MS = 150_000;
const toDay = (r) => ({
  date: String(r[0]).slice(0, 10),
  open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] || 0, oi: +r[6] || 0,
});

async function pastRows(key) {
  const enc = encodeURIComponent(key);
  const today = ymd(Date.now());
  let past = pastDays.get(key);
  if (!past || past.day !== today) {
    const rows = await getJson(`${BASE}/${enc}/days/1/${today}/${ymd(Date.now() - 20 * 86400_000)}`);
    past = { day: today, rows: rows.map(toDay) };
    pastDays.set(key, past);
  }
  return past;
}

// Completed daily rows (with OI) before `beforeDate` (YYYY-MM-DD), oldest
// first. Fetched once per IST day, so the Groww chain can compare its live OI
// with the previous session's close at no repeated cost.
async function dailyBefore(key, beforeDate) {
  const past = await pastRows(key);
  return past.rows.filter((d) => d.date < beforeDate).sort((a, b) => a.date.localeCompare(b.date));
}

async function dailyWithOI(key) {
  const enc = encodeURIComponent(key);
  const past = await pastRows(key);
  // Today's candle changes during the session; cache it briefly so a page
  // refresh does not refetch every contract.
  let lv = liveDays.get(key);
  if (!lv || Date.now() - lv.at > LIVE_TTL_MS) {
    lv = { at: Date.now(), rows: (await getJson(`${BASE}/intraday/${enc}/days/1`)).map(toDay) };
    liveDays.set(key, lv);
  }
  const live = lv.rows;
  const byDate = new Map();
  for (const d of [...past.rows, ...live]) byDate.set(d.date, d);
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { latest: days.at(-1) || null, prev: days.at(-2) || null };
}

module.exports = {
  enabled, isIndian, instrumentKey, fetchCandles, status, TF_UNIT,
  loadInstruments: freshInstruments, dailyWithOI, dailyBefore, ymd,
};
