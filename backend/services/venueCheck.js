// Cross-venue price verification.
//
// Why this exists: the integrity monitor's price_outlier check compares the
// entry price against the median of THE SAME CANDLES it was computed from. That
// is self-referential — if the app fetched the wrong instrument, or the wrong
// venue, or a stale mirror, the numbers are internally consistent and the check
// passes. It can only catch corruption WITHIN a feed, never a feed that is
// coherently wrong.
//
// This asks a second, independent venue what the price is. It is the only check
// here that could have caught the gold bug (XAUUSD served as GC=F futures,
// 1.48% off the user's spot chart) at the time it was shipped.
//
// Verified against Delta Exchange on 3 Aug 2026, which is where these are
// actually traded:
//   Delta's own BTC spot reference   62,779.90  vs Binance BTCUSDT  62,781.02
//   Delta's ONLY gold product is PAXGUSDT — the same instrument mapped here.

const TIMEOUT_MS = 8000;

async function getJSON(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// Each entry: an INDEPENDENT source for the same economic exposure, plus the
// tolerance beyond which the difference stops being venue spread and starts
// being a bug. Tolerances are set from measured cross-venue behaviour, not
// guessed — too tight and this cries wolf on normal spread.
const REFERENCES = {
  'BTC-USD': {
    label: 'Coinbase BTC-USD',
    tolerance_pct: 1.0,
    fetch: async () => {
      const d = await getJSON('https://api.coinbase.com/v2/prices/BTC-USD/spot');
      return parseFloat(d.data.amount);
    },
  },
  'ETH-USD': {
    label: 'Coinbase ETH-USD',
    tolerance_pct: 1.0,
    fetch: async () => {
      const d = await getJSON('https://api.coinbase.com/v2/prices/ETH-USD/spot');
      return parseFloat(d.data.amount);
    },
  },
  // Gold is the awkward one and the comment matters more than the code.
  //
  // There is no keyless SPOT XAUUSD feed available — Yahoo's XAUUSD=X and XAU=X
  // both 404, stooq 404s, and the metals APIs need a key. The only reachable
  // reference is the futures contract, which legitimately trades ABOVE spot by
  // the cost of carry (contango). Measured 3 Aug 2026: PAXG sat 1.33% under
  // GC=F, which is ordinary carry at current rates, not an error.
  //
  // So the tolerance is deliberately wide. This check can catch "gold is
  // suddenly 20% off" — a wrong instrument or a broken feed — and cannot
  // adjudicate a 1% spot-vs-futures difference. Claiming otherwise would be
  // inventing precision the data does not support.
  XAUUSD: {
    label: 'Yahoo GC=F (futures — trades above spot)',
    tolerance_pct: 4.0,
    expect_below: true,
    fetch: async () => {
      const d = await getJSON('https://query1.finance.yahoo.com/v8/finance/chart/GC%3DF?interval=1d&range=5d');
      return d.chart.result[0].meta.regularMarketPrice;
    },
  },
};

/**
 * @param {string} canonical  canonical symbol (BTC-USD, XAUUSD, ...)
 * @param {number} price      the price the app is using
 * @returns {object|null}     null when no independent reference exists
 */
async function crossCheck(canonical, price) {
  const ref = REFERENCES[canonical];
  if (!ref || !Number.isFinite(price)) return null;
  try {
    const other = await ref.fetch();
    if (!Number.isFinite(other) || other <= 0) {
      return { ok: null, reference: ref.label, reason: 'reference returned no price' };
    }
    const diff_pct = 100 * (price - other) / other;
    const within = Math.abs(diff_pct) <= ref.tolerance_pct;
    return {
      ok: within,
      reference: ref.label,
      reference_price: Number(other.toFixed(4)),
      app_price: Number(price.toFixed(4)),
      diff_pct: Number(diff_pct.toFixed(3)),
      tolerance_pct: ref.tolerance_pct,
      // A structurally expected sign is worth stating so a NEGATIVE gap against
      // futures does not read as the app being wrong.
      note: ref.expect_below
        ? 'Reference is a futures contract; the app price sitting slightly below it is contango, not an error.'
        : undefined,
    };
  } catch (e) {
    // An unreachable reference is not evidence the price is wrong. Report it as
    // unknown — reporting it as a failure would make an outage look like a bug
    // in the signal, which is the opposite of useful.
    return { ok: null, reference: ref.label, reason: `reference unreachable: ${e.message}` };
  }
}

module.exports = { crossCheck, REFERENCES };
