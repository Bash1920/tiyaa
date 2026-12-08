// Futures & options snapshot for one underlying (NIFTY, BANKNIFTY, SENSEX,
// FINNIFTY, MIDCPNIFTY, stock F&O like RELIANCE …), built from Upstox's free
// daily candles, which carry open interest. No login is needed.
//
// DESCRIPTIVE ONLY. It reports what the futures and option chain show (basis,
// OI build-up, OI walls, PCR, max pain, implied volatility); it does not turn
// them into a buy/sell call or an aggregate score. Every attempt to add more
// evidence to Tiyaa's signal made it worse (DEVELOPMENT.md), so these numbers
// are for the trader to read, not for the engine to vote with.
//
// Prices are last traded prices from the day's candle, so an illiquid strike
// can show a stale price; rows that have not traded in the latest session are
// flagged and get no IV.
//
// With the user's Groww Trade API keys in .env, spot, futures and the option
// chain (LTP, OI, IV, greeks) come live from Groww instead. Groww's chain has
// no OI-change field, so OI change is live OI minus the previous session's
// closing OI from Upstox's daily candles. Any Groww failure falls back to the
// Upstox-only snapshot.
const upstox = require('./upstox');
const groww = require('./groww');
const marketData = require('./marketData');

// Yahoo-style resolved symbol -> F&O underlying name in the instrument list.
const INDEX_UNDERLYING = {
  '^NSEI': 'NIFTY', '^NSEBANK': 'BANKNIFTY', '^CNXFIN': 'FINNIFTY',
  '^NSEMDCP50': 'MIDCPNIFTY', '^BSESN': 'SENSEX',
};
const DAY_MS = 86400_000;
const IST_MS = 5.5 * 3600_000;
const CACHE_MS = 150_000;   // matches upstox.js LIVE_TTL_MS
const LIVE_CACHE_MS = 15_000;   // Groww snapshot: ~5 requests, live data
const cache = new Map();

function underlyingFor(resolved) {
  const s = String(resolved).toUpperCase();
  if (INDEX_UNDERLYING[s]) return { name: INDEX_UNDERLYING[s], exchange: s === '^BSESN' ? 'BSE' : 'NSE' };
  const m = /^(.+)\.(NS|BO)$/.exec(s);
  return m ? { name: m[1], exchange: 'NSE' } : null;   // stock F&O trades on NSE
}

// Run async jobs with at most `n` in flight (Upstox allows 50/s; stay polite).
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { out[k] = { error: e.message }; }
    }
  }));
  return out;
}

// ------------------------------------------------------------------ pricing

function ncdf(x) {   // standard normal CDF (Abramowitz–Stegun 7.1.26)
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592)
    * t * Math.exp(-x * x / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

// Black-76 on the forward (undiscounted — the discount over days to a few
// weeks is well under the bid/ask noise in these prices).
function black76(F, K, T, vol, type) {
  const sd = vol * Math.sqrt(T);
  const d1 = (Math.log(F / K) + sd * sd / 2) / sd;
  const d2 = d1 - sd;
  return type === 'CE' ? F * ncdf(d1) - K * ncdf(d2) : K * ncdf(-d2) - F * ncdf(-d1);
}

function impliedVol(price, F, K, T, type) {
  const intrinsic = Math.max(0, type === 'CE' ? F - K : K - F);
  if (!(price > intrinsic) || !(T > 0)) return null;
  let lo = 0.005, hi = 3;
  if (black76(F, K, T, hi, type) < price) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (black76(F, K, T, mid, type) > price) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

function delta(F, K, T, vol, type) {
  const sd = vol * Math.sqrt(T);
  const d1 = (Math.log(F / K) + sd * sd / 2) / sd;
  return type === 'CE' ? ncdf(d1) : ncdf(d1) - 1;
}

// Contracts expire at 15:30 IST on the expiry date (the list stamps 23:59:59).
function expiryCloseMs(expiryMs) {
  const istDate = new Date(expiryMs + IST_MS).toISOString().slice(0, 10);
  return Date.parse(`${istDate}T15:30:00+05:30`);
}
const istDate = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);

// ------------------------------------------------------------------ helpers

function row(d) {
  if (!d?.latest) return null;
  const { latest, prev } = d;
  return {
    date: latest.date,
    ltp: latest.close,
    change: prev ? latest.close - prev.close : null,
    change_pct: prev && prev.close ? (latest.close - prev.close) / prev.close * 100 : null,
    oi: latest.oi,
    oi_change: prev ? latest.oi - prev.oi : null,
    oi_change_pct: prev && prev.oi ? (latest.oi - prev.oi) / prev.oi * 100 : null,
    volume: latest.volume,
    high: latest.high, low: latest.low,
  };
}

// A Groww live quote as a futures row.
function liveRow(q) {
  return {
    date: q.last_trade_time ? istDate(q.last_trade_time) : istDate(Date.now()),
    ltp: q.ltp,
    change: q.change,
    change_pct: q.change_pct,
    oi: q.oi,
    oi_change: q.oi_change,
    oi_change_pct: q.oi_change_pct,
    volume: q.volume,
    high: q.high, low: q.low,
  };
}

// The usual reading of price change against OI change.
function buildup(r) {
  if (!r || r.change == null || r.oi_change == null || !r.oi_change) return null;
  if (r.change >= 0) return r.oi_change > 0 ? 'long build-up' : 'short covering';
  return r.oi_change > 0 ? 'short build-up' : 'long unwinding';
}

// ------------------------------------------------------------------ main

async function snapshot(resolved, { expiry = null, strikes = 15 } = {}) {
  const und = underlyingFor(resolved);
  if (!und) return { available: false, reason: 'No F&O for this instrument' };
  strikes = Math.max(4, Math.min(40, +strikes || 15));

  const cacheKey = `${und.name}|${expiry || ''}|${strikes}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < (hit.ttl || CACHE_MS)) return hit.data;

  const { fo } = await upstox.loadInstruments();
  const now = Date.now();
  const mine = fo.filter((r) => r[0] === und.name && r[1] === und.exchange && expiryCloseMs(r[3]) > now);
  if (!mine.length) return { available: false, reason: `No live F&O contracts for ${und.name}` };

  const useGroww = groww.enabled();
  let liveErr = null;

  // Spot: Groww's live LTP, else the last completed 1-minute bar.
  let spot = null;
  let spotTime = null;
  if (useGroww) {
    try {
      const q = await groww.quote(resolved);
      spot = q.ltp;
      spotTime = q.last_trade_time || Date.now();
    } catch (e) { liveErr = e.message; }
  }
  if (spot == null) {
    const spotCandles = await marketData.fetchCandles(resolved, '1m', 1).catch(() => []);
    spot = spotCandles.at(-1)?.close ?? null;
    spotTime = spotCandles.at(-1)?.time ?? null;
  }

  // ---- futures (up to three months)
  const futs = mine.filter((r) => r[2] === 'FUT').sort((a, b) => a[3] - b[3]).slice(0, 3);
  let futData = null;
  if (useGroww && !liveErr) {
    try {
      const g = await groww.futureQuotes(und.name, und.exchange, 3);
      const byExp = new Map(g.map((q) => [q.expiry, q]));
      futData = futs.map((r) => {
        const q = byExp.get(istDate(r[3]));
        return q && q.ltp != null ? { live: q } : { error: 'no Groww quote' };
      });
      if (futData.every((x) => x.error)) futData = null;
    } catch (e) { liveErr = e.message; }
  }
  if (!futData) futData = await pool(futs, 3, (r) => upstox.dailyWithOI(r[6]));
  const futures = futs.map((r, i) => {
    const q = futData[i]?.live ? liveRow(futData[i].live) : row(futData[i]);
    const T = (expiryCloseMs(r[3]) - now) / (365 * DAY_MS);
    return {
      expiry: istDate(r[3]), lot: r[5], ...q,
      buildup: buildup(q),
      basis: q && spot ? q.ltp - spot : null,
      basis_pct: q && spot ? (q.ltp - spot) / spot * 100 : null,
      // Annualised carry implied by the premium — a rough cost-of-carry read.
      carry_pct_annual: q && spot && T > 0 ? (Math.log(q.ltp / spot) / T) * 100 : null,
      days_to_expiry: Math.max(0, Math.round((expiryCloseMs(r[3]) - now) / DAY_MS * 10) / 10),
    };
  });
  // The session the market data belongs to (latest futures day) — options
  // that last traded before it are stale.
  const session = futures.map((f) => f.date).filter(Boolean).sort().at(-1) || null;
  if (spot == null && futures[0]?.ltp) spot = futures[0].ltp;

  // ---- options for the chosen expiry
  const optRows = mine.filter((r) => r[2] === 'CE' || r[2] === 'PE');
  const expiries = [...new Set(optRows.map((r) => istDate(r[3])))].sort();
  const exp = expiry && expiries.includes(expiry) ? expiry : expiries[0];
  const forExp = optRows.filter((r) => istDate(r[3]) === exp);
  const allStrikes = [...new Set(forExp.map((r) => r[4]))].sort((a, b) => a - b);
  let atmIdx = 0;
  allStrikes.forEach((k, i) => { if (Math.abs(k - spot) < Math.abs(allStrikes[atmIdx] - spot)) atmIdx = i; });
  const shown = allStrikes.slice(Math.max(0, atmIdx - strikes), atmIdx + strikes + 1);
  const atm = allStrikes[atmIdx];
  const contracts = forExp.filter((r) => shown.includes(r[4]));

  // Live chain from Groww; OI change against the previous session's close.
  let optRowsLive = null;
  let liveFailed = 0;
  if (useGroww && !liveErr) {
    try {
      const g = await groww.optionChain(und.exchange, und.name, exp);
      if (!g.strikes.size) throw new Error('Groww returned an empty chain');
      if (g.underlying_ltp) spot = g.underlying_ltp;
      // The session the live numbers belong to: the futures' last trade date
      // (before the open that is still the previous day), else today.
      const sess = futures.map((f) => f.date).filter(Boolean).sort().at(-1) || istDate(now);
      const prevs = await pool(contracts, 10, (r) => upstox.dailyBefore(r[6], sess));
      optRowsLive = contracts.map((r, i) => {
        const leg = g.strikes.get(r[4])?.[r[2]];
        if (!leg || leg.ltp == null) { liveFailed++; return null; }
        const prev = Array.isArray(prevs[i]) ? prevs[i].at(-1) : null;
        if (!prev) liveFailed++;
        // Groww OI and volume are in lots; Upstox (prev) and this panel use units.
        const lot = r[5] || 1;
        leg.oi = leg.oi != null ? leg.oi * lot : null;
        leg.volume = leg.volume != null ? leg.volume * lot : null;
        return {
          date: sess,
          ltp: leg.ltp,
          change: prev ? leg.ltp - prev.close : null,
          change_pct: prev && prev.close ? (leg.ltp - prev.close) / prev.close * 100 : null,
          oi: leg.oi,
          oi_change: prev && leg.oi != null ? leg.oi - prev.oi : null,
          oi_change_pct: prev && prev.oi && leg.oi != null ? (leg.oi - prev.oi) / prev.oi * 100 : null,
          volume: leg.volume,
          high: null, low: null,
          iv: leg.iv, delta: leg.delta, gamma: leg.gamma, theta: leg.theta, vega: leg.vega,
          stale: !(leg.ltp > 0),
        };
      });
    } catch (e) { liveErr = e.message; optRowsLive = null; liveFailed = 0; }
  }
  const optData = optRowsLive ? [] : await pool(contracts, 10, (r) => upstox.dailyWithOI(r[6]));

  const T = Math.max((expiryCloseMs(forExp[0][3]) - now) / (365 * DAY_MS), 1 / (365 * 24));
  const byStrike = new Map(shown.map((k) => [k, { strike: k, CE: null, PE: null }]));
  // Contracts whose data could not be fetched (rate limit, network). A chain
  // with holes would put the walls and PCR in the wrong place, so say so.
  const failed = (optRowsLive ? liveFailed : optData.filter((x) => x?.error).length)
    + futData.filter((x) => x?.error).length;
  contracts.forEach((r, i) => {
    if (optRowsLive) { byStrike.get(r[4])[r[2]] = optRowsLive[i]; return; }
    const q = row(optData[i]);
    if (q) q.stale = Boolean(session && q.date < session);
    byStrike.get(r[4])[r[2]] = q;
  });

  // Forward from put–call parity at the ATM strike (works for weekly expiries
  // with no matching future); fall back to a same-expiry future, then spot.
  const a = byStrike.get(atm);
  let forward = null;
  if (a?.CE && a?.PE && !a.CE.stale && !a.PE.stale) forward = atm + a.CE.ltp - a.PE.ltp;
  const sameExpFut = futures.find((f) => f.expiry === exp && f.ltp);
  if (forward == null) forward = sameExpFut?.ltp ?? spot;

  for (const s of byStrike.values()) {
    for (const t of ['CE', 'PE']) {
      const q = s[t];
      if (!q || q.stale || !forward) continue;
      if (q.iv == null) {   // Groww supplies IV and greeks; Upstox rows need them computed
        const iv = impliedVol(q.ltp, forward, s.strike, T, t);
        q.iv = iv != null ? iv * 100 : null;
        q.delta = iv != null ? delta(forward, s.strike, T, iv, t) : null;
      }
      q.buildup = buildup(q);
    }
  }

  const chain = [...byStrike.values()];
  const sum = (t, f) => chain.reduce((acc, s) => acc + (s[t]?.[f] || 0), 0);
  const ceOI = sum('CE', 'oi');
  const peOI = sum('PE', 'oi');
  const maxBy = (t, f) => chain.reduce((best, s) => ((s[t]?.[f] || 0) > (best?.[t]?.[f] || 0) ? s : best), null);
  const ceWall = maxBy('CE', 'oi');
  const peWall = maxBy('PE', 'oi');
  const ceAdd = maxBy('CE', 'oi_change');
  const peAdd = maxBy('PE', 'oi_change');

  // Max pain over the strikes shown: the expiry price at which option buyers'
  // payoff (and so writers' loss) is smallest.
  let maxPain = null;
  let minPayout = Infinity;
  for (const k of shown) {
    let pay = 0;
    for (const s of chain) {
      pay += (s.CE?.oi || 0) * Math.max(0, k - s.strike) + (s.PE?.oi || 0) * Math.max(0, s.strike - k);
    }
    if (pay < minPayout) { minPayout = pay; maxPain = k; }
  }

  // ---- opening OI brief: where writers sit around spot, and who added more.
  // Side-aware walls: the biggest put OI at or below spot (support) and the
  // biggest call OI at or above it (resistance). The global maxima above can
  // sit on the wrong side of price, which reads oddly as "support".
  const below = chain.filter((x) => x.strike <= spot);
  const above = chain.filter((x) => x.strike >= spot);
  const supBelow = below.reduce((b, x) => ((x.PE?.oi || 0) > (b?.PE?.oi || 0) ? x : b), null);
  const resAbove = above.reduce((b, x) => ((x.CE?.oi || 0) > (b?.CE?.oi || 0) ? x : b), null);
  // Near-ATM window (±5 strikes) — where intraday positioning matters most.
  const ai = shown.indexOf(atm);
  const near = chain.filter((x) => Math.abs(shown.indexOf(x.strike) - ai) <= 5);
  const nSum = (t, f) => near.reduce((acc, x) => acc + (x[t]?.[f] || 0), 0);
  const nearCeAdd = nSum('CE', 'oi_change');
  const nearPeAdd = nSum('PE', 'oi_change');
  const nearCeOI = nSum('CE', 'oi');
  const nearPeOI = nSum('PE', 'oi');
  // One transparent rule, not a vote of several: compare the OI that call and
  // put writers ADDED near ATM in the last session.
  let lean = 'balanced';
  const big = Math.max(Math.abs(nearCeAdd), Math.abs(nearPeAdd));
  if (big > 0) {
    if (nearPeAdd > 0 && nearPeAdd >= 1.5 * Math.max(nearCeAdd, 0) && nearPeAdd - nearCeAdd > 0.15 * big) lean = 'put-heavy';
    else if (nearCeAdd > 0 && nearCeAdd >= 1.5 * Math.max(nearPeAdd, 0) && nearCeAdd - nearPeAdd > 0.15 * big) lean = 'call-heavy';
  }
  if (failed) lean = null;   // holes in the chain: no lean rather than a wrong one
  const brief = {
    window_strikes: near.length,
    near_ce_oi: nearCeOI, near_pe_oi: nearPeOI,
    near_pcr: nearCeOI ? nearPeOI / nearCeOI : null,
    near_ce_oi_change: nearCeAdd, near_pe_oi_change: nearPeAdd,
    lean,
    support: supBelow?.PE?.oi ? { strike: supBelow.strike, oi: supBelow.PE.oi, oi_change: supBelow.PE.oi_change } : null,
    resistance: resAbove?.CE?.oi ? { strike: resAbove.strike, oi: resAbove.CE.oi, oi_change: resAbove.CE.oi_change } : null,
  };

  const straddle = a?.CE && a?.PE && !a.CE.stale && !a.PE.stale ? a.CE.ltp + a.PE.ltp : null;
  const atmIVs = [a?.CE?.iv, a?.PE?.iv].filter((v) => v != null);

  const data = {
    available: true,
    underlying: und.name,
    exchange: und.exchange,
    spot, spot_time: spotTime,
    session,
    lot: forExp[0][5],
    futures,
    expiries,
    expiry: exp,
    days_to_expiry: Math.round(T * 365 * 10) / 10,
    forward,
    atm,
    step: allStrikes.length > 1 ? allStrikes[atmIdx + 1] - allStrikes[atmIdx] || allStrikes[1] - allStrikes[0] : null,
    chain,
    summary: {
      strikes_shown: shown.length,
      ce_oi: ceOI, pe_oi: peOI,
      pcr: ceOI ? peOI / ceOI : null,
      ce_oi_change: sum('CE', 'oi_change'), pe_oi_change: sum('PE', 'oi_change'),
      ce_wall: ceWall?.CE?.oi ? { strike: ceWall.strike, oi: ceWall.CE.oi } : null,
      pe_wall: peWall?.PE?.oi ? { strike: peWall.strike, oi: peWall.PE.oi } : null,
      ce_most_added: ceAdd?.CE?.oi_change > 0 ? { strike: ceAdd.strike, oi_change: ceAdd.CE.oi_change } : null,
      pe_most_added: peAdd?.PE?.oi_change > 0 ? { strike: peAdd.strike, oi_change: peAdd.PE.oi_change } : null,
      max_pain: failed ? null : maxPain,   // from a chain with holes it is meaningless
      atm_straddle: straddle,
      expected_move_pct: straddle && spot ? straddle / spot * 100 : null,
      atm_iv: atmIVs.length ? atmIVs.reduce((x, y) => x + y, 0) / atmIVs.length : null,
    },
    brief,
    incomplete: failed ? { failed, of: contracts.length + futs.length } : null,
    source: optRowsLive ? 'groww' : 'upstox',
    live: Boolean(optRowsLive),
    oi_change_basis: optRowsLive ? 'live OI minus the previous session close (Upstox daily)' : 'latest session vs previous session (Upstox daily)',
    groww_error: useGroww && liveErr ? liveErr : null,
    timestamp: new Date().toISOString(),
  };
  if (!failed) cache.set(cacheKey, { at: Date.now(), ttl: optRowsLive ? LIVE_CACHE_MS : CACHE_MS, data });
  return data;
}

module.exports = { snapshot, underlyingFor, impliedVol, black76 };
