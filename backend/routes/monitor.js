// Signal Bug Monitor — runs the watchlist and reports, per instrument, whether
// the signal is INTERNALLY SOUND.
//
// What this can and cannot tell you:
//   CAN  — the signal was built from closed, complete, current candles; the
//          levels are geometrically valid; the R:R matches what is displayed;
//          the badge matches the checklist; the exit profile is the one shown;
//          the trend check was not decided by a coin flip.
//   CANNOT — whether the trade will win. A signal can be flawless by every
//          check here and still lose. This monitor finds BUGS, not profits.
//
// That distinction is the whole point: a clean report means "nothing is broken",
// never "this trade is good".

const express = require('express');
const router = express.Router();

const { analyzeSymbol } = require('../services/analysisService');
const { canonicalSymbol, resolveSymbol } = require('../services/marketData');
const { crossCheck } = require('../services/venueCheck');

// The four the user watches. Kept explicit rather than derived from the DB so
// the monitor covers a fixed panel that does not drift as symbols come and go.
const WATCHLIST = [
  { symbol: 'BTCUSD', label: 'BTC',    venue: 'Binance BTCUSDT (24/7)' },
  { symbol: 'ETHUSD', label: 'ETHUSD', venue: 'Binance ETHUSDT (24/7)' },
  { symbol: 'XAUUSD', label: 'XAUUSD', venue: 'Binance PAXGUSDT — spot gold proxy' },
  { symbol: 'NIFTY',  label: 'NIFTY',  venue: 'Yahoo ^NSEI (NSE hours)' },
];

// Findings that describe the MARKET, not a defect in this app.
//
// Nifty trips the stale-data checks every evening and all weekend, and a ranging
// instrument converges its moving averages — neither is a malfunction. Painting
// those red would have the monitor crying wolf on most days, which is how a
// panel earns the habit of being ignored on the one day it matters.
//
// They are still reported, just as conditions rather than bugs.
const MARKET_CLOSED_CODES = new Set(['data_stale', 'data_stale_session', 'data_lagging']);
const CONDITION_CODES = new Set([...MARKET_CLOSED_CODES,
  'trend_coin_flip', 'contradictory_patterns', 'pattern_opposes_signal',
  'trend_lags_price']);

function summarise(sig) {
  const integ = sig.integrity || {};
  const issues = integ.issues || [];

  const closedMarket = issues.filter((i) => MARKET_CLOSED_CODES.has(i.code));
  const conditions = issues.filter((i) => CONDITION_CODES.has(i.code));
  const realBugs = issues.filter(
    (i) => i.severity !== 'info' && !CONDITION_CODES.has(i.code)
  );
  const critical = realBugs.filter((i) => i.severity === 'critical');

  let status;
  if (critical.length) status = 'bug';
  else if (closedMarket.length) status = 'market-closed';
  else if (realBugs.length) status = 'degraded';
  else status = 'clean';

  const conf = sig.confirmation || {};
  return {
    status,
    signal: sig.signal,
    confidence: sig.confidence,
    verdict: conf.verdict,
    score: conf.score != null ? `${conf.score}/${conf.max}` : null,
    entry: sig.entry_price,
    target: sig.target_price,
    stop: sig.stop_loss,
    risk_reward: sig.risk_reward_ratio,
    exit_profile: sig.exit_profile,
    timeframe: sig.timeframe,
    freshness: sig.freshness,
    bugs: realBugs.map((i) => ({ severity: i.severity, code: i.code, message: i.message, detail: i.detail })),
    market_notes: conditions.map((i) => ({ code: i.code, message: i.message, detail: i.detail })),
  };
}

// GET /api/v1/monitor?timeframe=1h
router.get('/', async (req, res) => {
  const timeframe = String(req.query.timeframe || '1h');

  // Run the watchlist concurrently — one slow or closed feed must not delay the
  // rest, and one failure must not take down the whole panel.
  const results = await Promise.all(
    WATCHLIST.map(async (item) => {
      try {
        const sig = await analyzeSymbol(item.symbol, timeframe);
        const row = { ...item, ...summarise(sig) };

        // Ask an INDEPENDENT venue what this instrument costs. Everything else
        // in the monitor validates the feed against itself, so a coherently
        // wrong feed passes every other check.
        row.mapping = {
          requested: item.symbol,
          canonical: canonicalSymbol(item.symbol),
          resolved: resolveSymbol(item.symbol),
        };
        row.venue_check = await crossCheck(row.mapping.canonical, sig.entry_price);

        // A confirmed price mismatch is a real defect and must colour the row.
        // ok === null means the reference was unreachable, which is not evidence
        // of anything and must NOT be treated as a failure.
        if (row.venue_check && row.venue_check.ok === false) {
          row.bugs.push({
            severity: 'critical',
            code: 'venue_price_mismatch',
            message: `Price disagrees with an independent venue by more than ${row.venue_check.tolerance_pct}% — possible wrong instrument or broken feed.`,
            detail: `app ${row.venue_check.app_price} vs ${row.venue_check.reference} ${row.venue_check.reference_price} (${row.venue_check.diff_pct > 0 ? '+' : ''}${row.venue_check.diff_pct}%)`,
          });
          row.status = 'bug';
        }
        return row;
      } catch (e) {
        // A thrown fetch is itself a finding — report it in the panel rather
        // than 500-ing the request and hiding the other three instruments.
        return {
          ...item,
          status: 'error',
          bugs: [{ severity: 'critical', code: 'analysis_failed', message: 'Analysis could not run for this instrument.', detail: e.message }],
          market_notes: [],
        };
      }
    })
  );

  const counts = results.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  const broken = results.filter((r) => r.status === 'bug' || r.status === 'error');

  res.json({
    success: true,
    timeframe,
    checked_at: new Date().toISOString(),
    overall: broken.length ? 'bugs-found' : 'no-bugs',
    headline: broken.length
      ? `${broken.length} instrument(s) with a real defect: ${broken.map((b) => b.label).join(', ')}`
      : 'No defects found. This means nothing is broken — it does not mean these trades will win.',
    counts,
    instruments: results,
    caveat: 'These checks verify the signal is internally sound: fresh closed candles, valid level geometry, honest R:R, matching checklist. They cannot tell you whether a trade will be profitable.',
  });
});

module.exports = router;
