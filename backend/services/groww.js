// Live Indian market data from Groww's Trade API (needs the user's own
// Trade API subscription). READ-ONLY: this module only calls market-data
// endpoints. It has no code path that places, modifies or cancels an order,
// and none should be added here.
//
// Sign-in is Groww's TOTP flow, so nothing has to be approved by hand each
// day: the access token expires at 06:00 IST, and the next request after that
// mints a new one from a fresh TOTP code. Two values in backend/.env, both
// created by the user at groww.in/trade-api/api-keys ("Generate TOTP token"):
//   GROWW_API_KEY      the TOTP token Groww shows (used as the bearer key)
//   GROWW_TOTP_SECRET  the base32 secret behind its QR code
// Neither is ever logged or returned by any route.
//
// What Groww adds over the free Upstox candles: live LTP/quotes with depth,
// live OI, and a live option chain with IV and greeks. MCX is not offered by
// Groww's API, so MCX stays on Upstox. Set INDIA_DATA=upstox (or yahoo) to
// switch Groww off without removing the keys.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { TF_MS } = require('./signalTiming');

const BASE = 'https://api.groww.in';
const INSTRUMENTS_URL = 'https://growwapi-assets.groww.in/instruments/instrument.csv';
const INSTRUMENTS_FILE = path.join(__dirname, '..', 'groww-instruments.json');
const DAY_MS = 86400_000;
const IST_MS = 5.5 * 3600_000;

const status = {
  token_ok: null, token_at: null, token_expires: null,
  last_ok_at: null, last_error: null, last_error_at: null,
};

function enabled() {
  const mode = (process.env.INDIA_DATA || '').toLowerCase();
  if (mode === 'yahoo' || mode === 'upstox') return false;
  return Boolean(process.env.GROWW_API_KEY && process.env.GROWW_TOTP_SECRET);
}

// Yahoo-style resolved symbols -> Groww cash instruments. Groww has no
// "Nifty Midcap 50" F&O index, but its candles exist as MIDCAP50.
const INDEX = {
  '^NSEI': ['NSE', 'NIFTY'], '^NSEBANK': ['NSE', 'BANKNIFTY'],
  '^CNXFIN': ['NSE', 'FINNIFTY'], '^CNXIT': ['NSE', 'NIFTYIT'],
  '^NSEMDCP50': ['NSE', 'MIDCAP50'], '^INDIAVIX': ['NSE', 'INDIAVIX'],
  '^BSESN': ['BSE', 'SENSEX'],
};

// [exchange, trading_symbol] for an NSE/BSE stock or index, else null.
function cashInstrument(resolved) {
  const s = String(resolved).toUpperCase();
  if (INDEX[s]) return INDEX[s];
  const m = /^(.+)\.(NS|BO)$/.exec(s);
  return m ? [m[2] === 'NS' ? 'NSE' : 'BSE', m[1]] : null;
}
const covers = (resolved) => Boolean(cashInstrument(resolved));

// ------------------------------------------------------------------ TOTP

function base32(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | alpha.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

// RFC 6238: HMAC-SHA1, 30-second steps, 6 digits (what authenticator apps use).
function totp(secret, now = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const h = crypto.createHmac('sha1', base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

// ------------------------------------------------------------------ token

let token = null;          // { value, expiresAt }
let minting = null;
let mintBlockedUntil = 0;  // Groww allows 150 token requests a day: never hammer it

// Tokens die at 06:00 IST; renew a minute early.
function nextSixAmIst(now = Date.now()) {
  const istMidnight = Math.floor((now + IST_MS) / DAY_MS) * DAY_MS - IST_MS;
  let t = istMidnight + 6 * 3600_000;
  if (t <= now) t += DAY_MS;
  return t;
}

async function mintToken() {
  if (Date.now() < mintBlockedUntil) {
    throw new Error(`Groww sign-in failed recently (${status.last_error}); retrying after ${new Date(mintBlockedUntil).toISOString()}`);
  }
  const res = await fetch(`${BASE}/v1/token/api/access`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GROWW_API_KEY}`,
      'Content-Type': 'application/json', Accept: 'application/json',
    },
    body: JSON.stringify({ key_type: 'totp', totp: totp(process.env.GROWW_TOTP_SECRET) }),
  });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  const value = body?.token || body?.payload?.token;
  if (!res.ok || !value) {
    mintBlockedUntil = Date.now() + 120_000;
    const why = body?.error?.errorMessage || body?.error?.message || body?.message || `HTTP ${res.status}`;
    status.token_ok = false;
    fail(`Groww sign-in: ${why}`);
    throw new Error(`Groww sign-in: ${why}`);
  }
  const exp = Date.parse(body?.expiry || body?.payload?.expiry || '');
  const expiresAt = Math.min(Number.isFinite(exp) ? exp : Infinity, nextSixAmIst()) - 60_000;
  token = { value, expiresAt };
  Object.assign(status, {
    token_ok: true, token_at: new Date().toISOString(), token_expires: new Date(expiresAt).toISOString(),
  });
  return token.value;
}

async function accessToken() {
  if (token && Date.now() < token.expiresAt) return token.value;
  if (!minting) minting = mintToken().finally(() => { minting = null; });
  return minting;
}

// ------------------------------------------------------------------ requests

function fail(msg) {
  status.last_error = msg;
  status.last_error_at = new Date().toISOString();
}

// Live data is 10 requests/s on Groww; keep a little under it for everything.
const GAP_MS = 120;
let nextSlot = 0;
async function slot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

let coolUntil = 0;
async function get(pathname, params = {}, attempt = 0) {
  if (!enabled()) throw new Error('Groww is not configured');
  if (Date.now() < coolUntil) { const e = new Error('Groww rate limit — cooling down'); e.httpStatus = 429; throw e; }
  const tok = await accessToken();
  await slot();
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
  const res = await fetch(`${BASE}${pathname}${qs ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json', 'X-API-VERSION': '1.0' },
  });
  if (res.status === 401 && attempt < 1) {   // token revoked or expired early
    token = null;
    return get(pathname, params, attempt + 1);
  }
  if (res.status === 429) {
    if (attempt < 1) { await new Promise((r) => setTimeout(r, 1200)); return get(pathname, params, attempt + 1); }
    coolUntil = Date.now() + 30_000;
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || String(body?.status || '').toUpperCase() === 'FAILURE') {
    const er = body?.error;
    const msg = er ? `${er.code || er.errorCode || ''} ${er.message || er.errorMessage || ''}`.trim() : `HTTP ${res.status}`;
    fail(`Groww ${pathname}: ${msg}`);
    const e = new Error(`Groww ${msg}`);
    e.httpStatus = res.status;
    throw e;
  }
  status.last_ok_at = new Date().toISOString();
  return body?.payload ?? body;
}

// ------------------------------------------------------------------ futures list

// Only the futures are kept from Groww's 150k-row CSV (the option chain
// endpoint names its own contracts): [underlying, exchange, expiry, trading_symbol, lot].
let futList = null;
async function futures() {
  if (futList && Date.now() - futList.at < DAY_MS) return futList.rows;
  try {
    const st = fs.statSync(INSTRUMENTS_FILE);
    if (Date.now() - st.mtimeMs < DAY_MS) {
      futList = { at: st.mtimeMs, rows: JSON.parse(fs.readFileSync(INSTRUMENTS_FILE, 'utf8')).fut };
      return futList.rows;
    }
  } catch { /* no cache yet */ }
  try {
    const res = await fetch(INSTRUMENTS_URL);
    if (!res.ok) throw new Error(`Groww instrument list HTTP ${res.status}`);
    const lines = (await res.text()).split('\n');
    const head = lines[0].split(',');
    const col = (n) => head.indexOf(n);
    const [cEx, cTs, cType, cSeg, cUnd, cExp, cLot] =
      ['exchange', 'trading_symbol', 'instrument_type', 'segment', 'underlying_symbol', 'expiry_date', 'lot_size'].map(col);
    const rows = [];
    for (const line of lines) {
      const f = line.split(',');
      if (f[cType] === 'FUT' && f[cSeg] === 'FNO') rows.push([f[cUnd], f[cEx], f[cExp], f[cTs], +f[cLot] || 1]);
    }
    fs.writeFileSync(INSTRUMENTS_FILE, JSON.stringify({ fut: rows }));
    futList = { at: Date.now(), rows };
  } catch (e) {
    try { futList = { at: Date.now(), rows: JSON.parse(fs.readFileSync(INSTRUMENTS_FILE, 'utf8')).fut }; } catch { throw e; }
  }
  return futList.rows;
}

// ------------------------------------------------------------------ live data

const num = (v) => (v == null || v === '' || Number.isNaN(+v) ? null : +v);

// Groww returns ohlc as a string such as "{open: 1, high: 2, low: 0.5, close: 1.5}".
function parseOhlc(o) {
  if (o && typeof o === 'object') return { open: num(o.open), high: num(o.high), low: num(o.low), close: num(o.close) };
  const out = {};
  for (const k of ['open', 'high', 'low', 'close']) {
    const m = new RegExp(`${k}\\W*([-\\d.]+)`).exec(String(o || ''));
    out[k] = m ? +m[1] : null;
  }
  return out;
}

function normQuote(q, extra = {}) {
  const ohlc = parseOhlc(q.ohlc);
  return {
    ...extra,
    ltp: num(q.last_price),
    change: num(q.day_change),
    change_pct: num(q.day_change_perc),
    open: ohlc.open, high: ohlc.high, low: ohlc.low, prev_close: ohlc.close,
    volume: num(q.volume),
    oi: num(q.open_interest),
    prev_oi: num(q.previous_open_interest),
    oi_change: num(q.oi_day_change),
    oi_change_pct: num(q.oi_day_change_percentage),
    iv: num(q.implied_volatility),
    bid: num(q.bid_price), bid_qty: num(q.bid_quantity),
    ask: num(q.offer_price), ask_qty: num(q.offer_quantity),
    total_buy_qty: num(q.total_buy_quantity), total_sell_qty: num(q.total_sell_quantity),
    depth: q.depth || null,
    upper_circuit: num(q.upper_circuit_limit), lower_circuit: num(q.lower_circuit_limit),
    week_52_high: num(q.week_52_high), week_52_low: num(q.week_52_low),
    // Documented as epoch ms; futures actually return epoch seconds.
    last_trade_time: q.last_trade_time ? (num(q.last_trade_time) < 1e12 ? num(q.last_trade_time) * 1000 : num(q.last_trade_time)) : null,
    source: 'groww',
  };
}

const quoteCache = new Map();
const QUOTE_TTL_MS = 2_000;   // many tabs polling share one request

async function rawQuote(exchange, segment, tradingSymbol) {
  const k = `${exchange}|${segment}|${tradingSymbol}`;
  const hit = quoteCache.get(k);
  if (hit && Date.now() - hit.at < QUOTE_TTL_MS) return hit.q;
  const q = await get('/v1/live-data/quote', { exchange, segment, trading_symbol: tradingSymbol });
  quoteCache.set(k, { at: Date.now(), q });
  return q;
}

// Live quote for a resolved NSE/BSE stock or index.
async function quote(resolved) {
  const ins = cashInstrument(resolved);
  if (!ins) throw new Error(`Groww has no cash instrument for ${resolved}`);
  return normQuote(await rawQuote(ins[0], 'CASH', ins[1]), { exchange: ins[0], trading_symbol: ins[1] });
}

// Live quotes for the nearest `n` futures of an underlying.
async function futureQuotes(underlying, exchange, n = 3) {
  const today = new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
  const rows = (await futures())
    .filter((r) => r[0] === underlying && r[1] === exchange && r[2] >= today)
    .sort((a, b) => a[2].localeCompare(b[2])).slice(0, n);
  const out = [];
  for (const r of rows) {
    const q = normQuote(await rawQuote(exchange, 'FNO', r[3]), { expiry: r[2], trading_symbol: r[3], lot: r[4] });
    // Groww counts F&O open interest in contracts (lots); Tiyaa, like Upstox
    // and NSE's own figures, uses units. Checked 8 Dec 2026: Groww x lot ==
    // Upstox exactly. Its oi_day_change field matched neither, so OI change
    // is recomputed from open_interest and previous_open_interest.
    if (q.oi != null) q.oi *= r[4];
    if (q.prev_oi != null) q.prev_oi *= r[4];
    q.oi_change = q.oi != null && q.prev_oi != null ? q.oi - q.prev_oi : null;
    q.oi_change_pct = q.oi_change != null && q.prev_oi ? q.oi_change / q.prev_oi * 100 : null;
    out.push(q);
  }
  return out;
}

// Groww's live option chain for one expiry:
//   { underlying_ltp, strikes: { "25000": { CE: {...}, PE: {...} } } }
// normalised to Map(strike -> { CE, PE }) with ltp, oi, volume, iv (percent)
// and greeks. Groww documents no OI-change field on the chain. Its OI (and
// volume) are in CONTRACTS: multiply by the lot size for units (fno.js does).
async function optionChain(exchange, underlying, expiry) {
  const p = await get(`/v1/option-chain/exchange/${exchange}/underlying/${encodeURIComponent(underlying)}`, { expiry_date: expiry });
  const strikes = new Map();
  for (const [k, v] of Object.entries(p?.strikes || {})) {
    const leg = (x) => {
      if (!x) return null;
      const g = x.greeks || {};
      let iv = num(g.iv);
      if (iv != null && iv > 0 && iv < 3) iv *= 100;   // accept a fraction or a percent
      return {
        trading_symbol: x.trading_symbol || null,
        ltp: num(x.ltp), oi: num(x.open_interest), volume: num(x.volume),
        iv, delta: num(g.delta), gamma: num(g.gamma), theta: num(g.theta), vega: num(g.vega),
      };
    };
    strikes.set(+k, { CE: leg(v.CE), PE: leg(v.PE) });
  }
  return { underlying_ltp: num(p?.underlying_ltp), strikes };
}

// ------------------------------------------------------------------ candles

const INTERVAL = {
  '1m': ['1minute', 30], '5m': ['5minute', 30], '15m': ['15minute', 90], '30m': ['30minute', 90],
  '1h': ['1hour', 180], '4h': ['4hour', 180], '1d': ['1day', 180], '1w': ['1week', 180],
};
const SESSION_OPEN_MS = (9 * 60 + 15) * 60_000;
const istStamp = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 19).replace('T', ' ');

// A candle time may come as "yyyy-MM-dd HH:mm:ss" (IST) or epoch seconds/ms.
function parseTime(t) {
  if (typeof t === 'number') return t < 1e12 ? t * 1000 : t;
  if (/^\d+$/.test(String(t))) return parseTime(+t);
  const ms = Date.parse(`${String(t).replace(' ', 'T')}+05:30`);
  return Number.isFinite(ms) ? ms : Date.parse(t);
}

async function fetchCandles(resolved, timeframe, limit) {
  const iv = INTERVAL[timeframe];
  if (!iv) throw new Error(`Groww has no "${timeframe}" bar`);
  const ins = cashInstrument(resolved);
  if (!ins) throw new Error(`no Groww instrument for ${resolved}`);
  const [interval, windowDays] = iv;
  const daily = timeframe === '1d';
  const byTime = new Map();
  let to = Date.now();
  for (let i = 0; i < 8 && byTime.size < limit; i++) {
    const from = to - windowDays * DAY_MS;
    const p = await get('/v1/historical/candles', {
      exchange: ins[0], segment: 'CASH', groww_symbol: `${ins[0]}-${ins[1]}`,
      start_time: istStamp(from), end_time: istStamp(to), candle_interval: interval,
    });
    const rows = p?.candles || [];
    for (const r of rows) {
      let t = parseTime(r[0]);
      // Day bars stamped at midnight IST: move to the 09:15 open, as upstox.js
      // does, so the same day has one timestamp whichever feed served it.
      if (daily && ((t + IST_MS) % DAY_MS) === 0) t += SESSION_OPEN_MS;
      if (!byTime.has(t)) byTime.set(t, { time: t, open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] || 0 });
    }
    if (!rows.length && i > 0) break;
    to = from - 1000;
  }
  let candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  if (!candles.length) throw new Error(`Groww returned no candles for ${ins.join(':')}`);
  const barMs = TF_MS[timeframe];
  if (barMs) {   // drop the bar that is still forming
    const done = candles.filter((c) => c.time + barMs <= Date.now());
    if (done.length) candles = done;
  }
  return candles.slice(-limit);
}

function publicStatus() {
  return { enabled: enabled(), configured: Boolean(process.env.GROWW_API_KEY && process.env.GROWW_TOTP_SECRET), ...status };
}

module.exports = {
  enabled, covers, quote, futureQuotes, optionChain, fetchCandles,
  status: publicStatus, accessToken, totp, nextSixAmIst, parseOhlc, parseTime,
};
