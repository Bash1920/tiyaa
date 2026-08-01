// Exit-profile A/B scorecard.
//
// Both profiles are attached to the SAME signal at generation time and resolved
// against the SAME candles, so this compares exits with the market held fixed.
// A sequential comparison ("run v2 for a month, then legacy") cannot do that —
// it confounds the profile with whatever that month happened to do.
//
// Expectancy is in R (R = the risk taken), because the two profiles risk
// different amounts per trade and raw win rates are therefore not comparable:
// v2 wins far more often but each win is worth less.
const express = require('express');
const db = require('../services/db');

const router = express.Router();

// 'scratch' = a moving stop was pulled to entry and then hit: the trade closed
// flat. It is a resolved result worth 0R, distinct from 'lost' (-1R) and from
// 'expired' (also 0R, but because the window ran out rather than a stop firing).
// Keeping them separate is the only way to see whether a breakeven stop is
// converting losses into scratches or just cutting winners short.
const RESOLVED = ['won', 'lost', 'expired', 'scratch'];

// Which column holds which profile is NOT fixed: live signals put the active
// profile in the main columns, while the historical backfill put 'legacy' there.
// Scoring by column position would therefore average two different profiles
// together. Always resolve a row to (profileName -> outcome, rr) first.
function sidesOf(row) {
  const out = [];
  if (row.exit_profile) {
    out.push({ profile: row.exit_profile, outcome: row.outcome, rr: row.risk_reward_ratio });
  }
  if (row.alt_profile) {
    out.push({ profile: row.alt_profile, outcome: row.alt_outcome, rr: row.alt_risk_reward_ratio });
  }
  return out;
}

function scoreProfile(rows, profile) {
  const xs = [];
  let won = 0, lost = 0, expired = 0, scratched = 0;
  for (const row of rows) {
    const side = sidesOf(row).find((s) => s.profile === profile);
    if (!side || !RESOLVED.includes(side.outcome)) continue;
    const rr = side.rr ?? 0;
    if (side.outcome === 'won') { won += 1; xs.push(rr); }
    else if (side.outcome === 'lost') { lost += 1; xs.push(-1); }
    else if (side.outcome === 'scratch') { scratched += 1; xs.push(0); }
    else { expired += 1; xs.push(0); }
  }
  const n = xs.length;
  const decided = won + lost;
  const r = xs.reduce((a, b) => a + b, 0);
  let ci = null;
  if (n > 1) {
    const mean = r / n;
    const ss = xs.reduce((a, x) => a + (x - mean) ** 2, 0);
    const se = Math.sqrt(ss / (n - 1)) / Math.sqrt(n);
    ci = [+(mean - 1.96 * se).toFixed(3), +(mean + 1.96 * se).toFixed(3)];
  }
  return {
    profile,
    resolved: n,
    won,
    lost,
    expired,
    scratched,
    // Win rate counts only decided trades (won vs lost). Scratches are excluded
    // deliberately: a breakeven exit is neither, and folding it in either way
    // would flatter or punish the moving-stop profile for the wrong reason.
    win_rate: decided ? +(100 * won / decided).toFixed(1) : null,
    total_R: +r.toFixed(2),
    expectancy_R: n ? +(r / n).toFixed(3) : null,
    ci95: ci,
  };
}

router.get('/', (req, res) => {
  try {
    const { symbol, timeframe } = req.query;
    let sql = 'SELECT * FROM trading_signals WHERE alt_profile IS NOT NULL';
    const params = [];
    if (symbol) { sql += ' AND symbol = ?'; params.push(String(symbol).toUpperCase()); }
    if (timeframe) { sql += ' AND timeframe = ?'; params.push(String(timeframe)); }
    const rows = db.db.prepare(sql).all(...params);

    if (!rows.length) {
      return res.json({
        success: true,
        status: 'no_data',
        note: 'No signals carry both profiles yet. Every new signal from now on does; '
            + 'outcomes appear as their validity windows close.',
        live_profile: null,
        pairs: 0,
      });
    }

    const profiles = [...new Set(rows.flatMap((r) => sidesOf(r).map((s) => s.profile)))].sort();
    // Like-for-like: only rows where EVERY profile on the row resolved.
    const both = rows.filter((r) => {
      const sides = sidesOf(r);
      return sides.length >= 2 && sides.every((s) => RESOLVED.includes(s.outcome));
    });

    const byTimeframe = {};
    for (const tf of [...new Set(both.map((r) => r.timeframe || '?'))].sort()) {
      const sub = both.filter((r) => (r.timeframe || '?') === tf);
      byTimeframe[tf] = { pairs: sub.length, profiles: profiles.map((p) => scoreProfile(sub, p)) };
    }

    const paired = profiles.map((p) => scoreProfile(both, p));
    let verdict = 'inconclusive';
    if (both.length >= 30 && paired.length === 2 && paired.every((p) => p.expectancy_R != null)) {
      const [a, b] = paired;
      const overlap = a.ci95 && b.ci95 && a.ci95[0] <= b.ci95[1] && b.ci95[0] <= a.ci95[1];
      if (overlap) verdict = 'too_close_to_call';
      else verdict = `${(a.expectancy_R > b.expectancy_R ? a : b).profile}_better`;
    }

    res.json({
      success: true,
      status: 'ok',
      active_profile_for_new_signals: process.env.TIYAA_EXITS || 'v2',
      profiles,
      signals_carrying_both: rows.length,
      all_resolved: profiles.map((p) => scoreProfile(rows, p)),
      like_for_like: { pairs: both.length, profiles: paired },
      by_timeframe: byTimeframe,
      verdict,
      note: 'Same signals, same candles — only the exit levels differ. Scored by profile '
          + 'name, not column, because the backfill and live path store them differently. '
          + 'A verdict needs 30+ resolved pairs and non-overlapping 95% intervals.',
    });
  } catch (err) {
    res.status(500).json({ error: 'ab compare failed', details: err.message });
  }
});

module.exports = router;
