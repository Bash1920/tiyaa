// Engine scorecard: rule engine vs LLM, scored on their own resolved outcomes.
//
// Two things this deliberately does NOT do:
//
//  1. It does not report a winner from historical rows. LLM signals can only be
//     judged on bars that had not happened when the model answered — these
//     models were trained on data covering any past window, so a replay may be
//     recalling the outcome rather than predicting it. Only forward-generated
//     signals count, and `first_seen` is reported so that is checkable.
//
//  2. It does not treat a lead as a result until there is enough of it. A
//     handful of resolved trades will happily show a 40-point gap that means
//     nothing; the verdict stays 'insufficient_data' until both engines have
//     30+ resolved signals and their 95% intervals separate.
const express = require('express');
const db = require('../services/db');

const router = express.Router();
const RESOLVED = ['won', 'lost', 'expired', 'scratch'];

// Four distinct sources share this table. Folding the manual vision reads or
// the pre-versioning rows into 'rules' would inflate the rule engine's sample
// with signals it never produced.
function engineOf(row) {
  const m = String(row.model_version || '');
  if (m.startsWith('llm:')) return 'llm';
  if (m.startsWith('vision:')) return 'vision';
  if (m.startsWith('rules')) return 'rules';
  return 'unversioned';
}

function score(rows) {
  const xs = [];
  let won = 0, lost = 0, expired = 0, scratched = 0;
  for (const r of rows) {
    if (!RESOLVED.includes(r.outcome)) continue;
    const rr = r.risk_reward_ratio ?? 0;
    if (r.outcome === 'won') { won += 1; xs.push(rr); }
    else if (r.outcome === 'lost') { lost += 1; xs.push(-1); }
    else if (r.outcome === 'scratch') { scratched += 1; xs.push(0); }
    else { expired += 1; xs.push(0); }
  }
  const n = xs.length;
  const total = xs.reduce((a, b) => a + b, 0);
  let ci = null;
  if (n > 1) {
    const mean = total / n;
    const ss = xs.reduce((a, x) => a + (x - mean) ** 2, 0);
    const se = Math.sqrt(ss / (n - 1)) / Math.sqrt(n);
    ci = [+(mean - 1.96 * se).toFixed(3), +(mean + 1.96 * se).toFixed(3)];
  }
  return {
    resolved: n,
    won,
    lost,
    expired,
    scratched,
    win_rate: (won + lost) ? +(100 * won / (won + lost)).toFixed(1) : null,
    expectancy_R: n ? +(total / n).toFixed(3) : null,
    ci95: ci,
  };
}

router.get('/', (req, res) => {
  try {
    const { symbol, timeframe } = req.query;
    let sql = 'SELECT * FROM trading_signals WHERE 1=1';
    const params = [];
    if (symbol) { sql += ' AND symbol = ?'; params.push(String(symbol).toUpperCase()); }
    if (timeframe) { sql += ' AND timeframe = ?'; params.push(String(timeframe)); }
    const rows = db.db.prepare(sql).all(...params);

    const groups = {};
    for (const r of rows) {
      const engine = engineOf(r);
      (groups[engine] = groups[engine] || []).push(r);
    }

    const engines = {};
    for (const [name, list] of Object.entries(groups)) {
      const s = score(list);
      s.generated = list.length;
      s.models = [...new Set(list.map((r) => r.model_version || 'unknown'))];
      s.first_seen = list.reduce((a, r) => (!a || (r.created_at && r.created_at < a) ? r.created_at : a), null);
      s.pending = list.filter((r) => r.outcome === 'pending').length;
      engines[name] = s;
    }

    // Head-to-head: only bars where BOTH engines fired and BOTH resolved.
    const key = (r) => `${r.symbol}|${r.timeframe}|${r.bar_time}`;
    const byKey = {};
    for (const r of rows) {
      const engine = String(r.model_version || '').startsWith('llm:') ? 'llm' : 'rules';
      (byKey[key(r)] = byKey[key(r)] || {})[engine] = r;
    }
    const paired = Object.values(byKey).filter(
      (p) => p.rules && p.llm
        && RESOLVED.includes(p.rules.outcome) && RESOLVED.includes(p.llm.outcome)
        // Same bar is not enough: if the two rows were anchored to different
        // entry prices the difference is partly the entry, not the decision.
        && p.rules.entry_price === p.llm.entry_price,
    );
    const headToHead = {
      pairs: paired.length,
      rules: score(paired.map((p) => p.rules)),
      llm: score(paired.map((p) => p.llm)),
      agreed: paired.filter((p) => p.rules.signal_type === p.llm.signal_type).length,
    };

    let verdict = 'insufficient_data';
    const a = headToHead.rules.expectancy_R;
    const b = headToHead.llm.expectancy_R;
    if (paired.length >= 30 && a != null && b != null) {
      const ra = headToHead.rules.ci95;
      const rb = headToHead.llm.ci95;
      const overlap = ra && rb && ra[0] <= rb[1] && rb[0] <= ra[1];
      verdict = overlap ? 'too_close_to_call' : (b > a ? 'llm_better' : 'rules_better');
    }

    res.json({
      success: true,
      engines,
      head_to_head: headToHead,
      verdict,
      caveat: 'LLM results are only meaningful for signals generated BEFORE the outcome existed. '
            + 'These models were trained on historical price data, so any backfilled or replayed '
            + 'LLM signal may reflect memory rather than prediction. Check first_seen.',
      note: 'A verdict needs 30+ resolved pairs on the same bars and non-overlapping 95% intervals.',
    });
  } catch (err) {
    res.status(500).json({ error: 'engine compare failed', details: err.message });
  }
});

module.exports = router;
