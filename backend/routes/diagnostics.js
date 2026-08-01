// GET /api/v1/diagnostics — full system self-test.
// Run this any time you want to know whether the engine can be trusted right
// now. It exercises the real code paths (data feeds, Python engine, database,
// signal integrity) rather than reporting cached state.
const express = require('express');
const router = express.Router();
const db = require('../services/db');
const marketData = require('../services/marketData');
const analysisService = require('../services/analysisService');
const llmSignal = require('../services/llmSignal');

const PROBES = [
  { symbol: 'BTC-USD', timeframe: '1h', label: 'crypto (Binance, real-time)' },
  { symbol: 'XAUUSD', timeframe: '1h', label: 'spot gold (Binance PAXG, real-time)' },
  { symbol: 'NIFTY', timeframe: '1h', label: 'Indian index (Yahoo)' },
  { symbol: 'EURUSD', timeframe: '1h', label: 'forex (Yahoo)' },
];

async function probe(p) {
  const started = Date.now();
  try {
    const sig = await analysisService.analyzeSymbol(p.symbol, p.timeframe, 200);
    const integ = sig.integrity || {};
    return {
      ...p,
      ok: integ.status !== 'critical',
      status: integ.status || 'unknown',
      signal: sig.signal,
      confidence: sig.confidence,
      verdict: sig.confirmation?.verdict,
      issues: (integ.issues || []).filter((i) => i.severity !== 'info'),
      ms: Date.now() - started,
    };
  } catch (err) {
    return { ...p, ok: false, status: 'error', error: err.message, ms: Date.now() - started };
  }
}

router.get('/', async (_req, res) => {
  const checks = [];

  // 1. Database
  try {
    const integrity = db.db.prepare('PRAGMA integrity_check').get().integrity_check;
    const rows = db.db.prepare('SELECT COUNT(*) n FROM trading_signals').get().n;
    checks.push({ name: 'database', ok: integrity === 'ok', detail: `${integrity}, ${rows} signals stored` });
  } catch (err) {
    checks.push({ name: 'database', ok: false, detail: err.message });
  }

  // 2. LLM provider keys (optional — the rule engine needs none of them)
  try {
    const k = llmSignal.keyStatus();
    const anyKey = k.gemini.set || k.groq.set;
    checks.push({
      name: 'llm_provider', ok: true,
      detail: anyKey ? `active: ${k.active}` : 'none configured — 🧠 LLM signal unavailable (rule engine unaffected)',
    });
  } catch (err) {
    checks.push({ name: 'llm_provider', ok: false, detail: err.message });
  }

  // 3. Outcome resolver — the record's completeness depends on it running
  try {
    const r = require('../services/outcomeResolver').getStats();
    const row = db.db.prepare(`
      SELECT SUM(outcome IN ('won','lost','expired','scratch')) done,
             SUM(outcome = 'pending') pending, COUNT(*) total
      FROM trading_signals`).get();
    const pct = row.total ? Math.round(100 * row.done / row.total) : 0;
    checks.push({
      name: 'outcome_resolver',
      ok: r.lastRun != null && !r.lastError,
      detail: r.lastRun
        ? `${pct}% of signals scored, ${row.pending} pending · ${r.resolved} resolved since boot`
        : 'has not run yet (first sweep is 10s after start)',
    });
  } catch (err) {
    checks.push({ name: 'outcome_resolver', ok: false, detail: err.message });
  }

  // 4. Timeframe validation is actually enforced (regression guard)
  try {
    const timing = require('../services/signalTiming');
    const rejects = !timing.isValidTimeframe('99z') && timing.isValidTimeframe('1h');
    checks.push({ name: 'timeframe_validation', ok: rejects, detail: rejects ? 'enforced' : 'NOT enforced' });
  } catch (err) {
    checks.push({ name: 'timeframe_validation', ok: false, detail: err.message });
  }

  // 4. Live signal probes across every data source
  const probes = await Promise.all(PROBES.map(probe));

  const failedChecks = checks.filter((c) => !c.ok);
  const failedProbes = probes.filter((p) => !p.ok);
  const warnProbes = probes.filter((p) => p.ok && p.status === 'warning');

  res.json({
    success: true,
    overall: failedChecks.length || failedProbes.length ? 'action_needed'
      : warnProbes.length ? 'degraded' : 'healthy',
    summary: {
      system_checks: `${checks.length - failedChecks.length}/${checks.length} passed`,
      signal_probes: `${probes.length - failedProbes.length}/${probes.length} healthy`,
      needs_attention: [...failedChecks.map((c) => c.name), ...failedProbes.map((p) => p.symbol)],
    },
    checks,
    probes,
    checked_at: new Date().toISOString(),
  });
});

module.exports = router;
