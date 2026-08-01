// Track record — how close is the gate to being confirmed rather than hoped for?
//
// The point of this endpoint is to answer one question honestly: has enough
// resolved evidence accumulated to trust the TAKE gate, or not yet? It reports
// progress toward that, not a verdict it cannot support.
//
// Confirmation here means two things at once, and BOTH must hold:
//   1. enough resolved signals that the interval is meaningful (>= 100)
//   2. a 95% interval whose lower bound is above zero
// A sample of 12 trades showing +0.9R is not an edge, and this will say so.
const express = require('express');
const db = require('../services/db');

const router = express.Router();
const RESOLVED = ['won', 'lost', 'expired', 'scratch'];

// Milestones the caller is walking toward. 30 is the first point an interval is
// worth reading at all; 100 is where a small edge becomes distinguishable from
// zero; 150+ is where it is worth acting on.
const MILESTONES = [30, 100, 150];

function score(rows) {
  const xs = [];
  let won = 0, lost = 0, expired = 0;
  for (const r of rows) {
    if (!RESOLVED.includes(r.outcome)) continue;
    const rr = r.risk_reward_ratio ?? 0;
    if (r.outcome === 'won') { won += 1; xs.push(rr); }
    else if (r.outcome === 'lost') { lost += 1; xs.push(-1); }
    else { expired += 1; xs.push(0); }
  }
  const n = xs.length;
  const total = xs.reduce((a, b) => a + b, 0);
  let ci = null, se = null;
  if (n > 1) {
    const mean = total / n;
    const ss = xs.reduce((a, x) => a + (x - mean) ** 2, 0);
    se = Math.sqrt(ss / (n - 1)) / Math.sqrt(n);
    ci = [+(mean - 1.96 * se).toFixed(3), +(mean + 1.96 * se).toFixed(3)];
  }
  return {
    resolved: n,
    won,
    lost,
    expired,
    win_rate: (won + lost) ? +(100 * won / (won + lost)).toFixed(1) : null,
    expectancy_R: n ? +(total / n).toFixed(3) : null,
    ci95: ci,
    total_R: +total.toFixed(2),
  };
}

router.get('/', (req, res) => {
  try {
    const timeframe = req.query.timeframe || '1h';
    const rows = db.db.prepare(`
      SELECT * FROM trading_signals
      WHERE timeframe = ? AND COALESCE(model_version,'') NOT LIKE 'llm:%'
    `).all(timeframe);

    const withVerdict = rows.filter((r) => r.verdict != null);
    const takes = withVerdict.filter((r) => r.verdict === 'take');
    const s = score(takes);

    // Rate of accumulation, so "how much longer" is measured rather than guessed.
    const stamps = takes.map((r) => r.created_at).filter(Boolean).sort();
    let perDay = null;
    if (stamps.length >= 2) {
      const days = (Date.parse(`${stamps[stamps.length - 1]}Z`) - Date.parse(`${stamps[0]}Z`)) / 86400000;
      if (days > 0.5) perDay = +(takes.length / days).toFixed(2);
    }

    const progress = MILESTONES.map((m) => ({
      milestone: m,
      reached: s.resolved >= m,
      remaining: Math.max(0, m - s.resolved),
      eta_days: perDay && s.resolved < m ? Math.ceil((m - s.resolved) / perDay) : 0,
    }));

    // The honest verdict. Both conditions, or it is not confirmed.
    let status = 'gathering';
    let note;
    if (s.resolved < 30) {
      status = 'gathering';
      note = 'Too few resolved TAKE signals to read anything. Watch, do not conclude.';
    } else if (s.resolved < 100) {
      status = 'early_read';
      note = 'Enough for a first impression, not enough to act on. Intervals this wide move a lot.';
    } else if (s.ci95 && s.ci95[0] > 0) {
      status = 'edge_confirmed';
      note = 'Sample is adequate and the 95% interval clears zero. This is as close to confirmed as this data gets.';
    } else if (s.ci95 && s.ci95[1] < 0) {
      status = 'edge_refuted';
      note = 'Sample is adequate and the interval sits below zero. The gate is not profitable as configured.';
    } else {
      status = 'inconclusive';
      note = 'Sample is adequate but the interval still spans zero. No edge demonstrated either way.';
    }

    res.json({
      success: true,
      timeframe,
      status,
      note,
      take_signals: {
        generated: takes.length,
        ...s,
        pending: takes.filter((r) => r.outcome === 'pending').length,
        per_day: perDay,
      },
      progress,
      // Everything else, for context — a TAKE rate that has drifted is worth
      // seeing next to the result.
      all_verdicts: ['take', 'consider', 'skip', 'no-setup'].map((v) => ({
        verdict: v,
        count: withVerdict.filter((r) => r.verdict === v).length,
        ...score(withVerdict.filter((r) => r.verdict === v)),
      })),
      coverage: {
        signals_with_verdict: withVerdict.length,
        signals_total: rows.length,
        note: withVerdict.length < rows.length
          ? 'Rows without a verdict predate verdict storage and cannot be counted.'
          : 'All rows carry a verdict.',
      },
    });
  } catch (err) {
    res.status(500).json({ error: 'track record failed', details: err.message });
  }
});

module.exports = router;
