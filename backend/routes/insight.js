// GET /api/v1/insight/:symbol?tf=1h
//
// Descriptive multi-timeframe analysis for the /analyze.html dashboard.
// READ-ONLY with respect to the signal record: it never calls analyzeSymbol and
// never writes a signal, so opening the dashboard on twenty instruments does
// not add twenty unscored signals to the track record that is being measured.
// (fetchCandles still caches candles in the DB, as every data read does.)
const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const marketData = require('../services/marketData');
const timing = require('../services/signalTiming');

const router = express.Router();

const ML_DIR = path.join(__dirname, '..', '..', 'ml');
const SCRIPT = path.join(ML_DIR, 'insight.py');
const PYTHON_BIN = process.env.PYTHON_BIN || path.join(ML_DIR, 'venv', 'bin', 'python');

// The multi-timeframe table. All four exist on both Yahoo and Binance.
const FRAMES = ['15m', '1h', '1d', '1w'];
const BARS = 300;
// Daily needs a full calendar year for the 52-week range — crypto trades
// every day, so 300 bars falls ~2 months short.
const BARS_FOR = { '1d': 400 };
const PY_TIMEOUT_MS = 20_000;

function runInsight(payload) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON_BIN, [SCRIPT], { cwd: ML_DIR });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('insight engine timed out'));
    }, PY_TIMEOUT_MS);
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out);
        if (parsed.error) return reject(new Error(parsed.error));
        resolve(parsed);
      } catch {
        reject(new Error(`insight engine failed: ${(err || out).slice(0, 300)}`));
      }
    });
    proc.stdin.end(JSON.stringify(payload));
  });
}

router.get('/:symbol', async (req, res) => {
  const raw = String(req.params.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol is required' });
  const primary = req.query.tf || '1h';
  if (!timing.isValidTimeframe(primary)) {
    return res.status(400).json({
      error: `unsupported timeframe: ${primary}`,
      details: `supported: ${timing.SUPPORTED_TIMEFRAMES.join(', ')}`,
    });
  }

  const tfs = FRAMES.includes(primary) ? FRAMES : [primary, ...FRAMES];
  const settled = await Promise.allSettled(
    tfs.map((tf) => marketData.fetchCandlesWithSource(raw, tf, BARS_FOR[tf] || BARS)),
  );

  const frames = {};
  const fetchErrors = {};
  const sources = {};
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value.candles.length) {
      frames[tfs[i]] = r.value.candles;
      sources[tfs[i]] = r.value.source;
    }
    else fetchErrors[tfs[i]] = r.reason?.message || 'no data';
  });

  if (!Object.keys(frames).length) {
    return res.status(502).json({
      error: `No market data for "${raw}"`,
      details: Object.values(fetchErrors)[0],
      hint: 'Try NSE:RELIANCE, NIFTY, BANKNIFTY, BTCUSD, XAUUSD, EURUSD, AAPL',
    });
  }

  try {
    const result = await runInsight({ symbol: raw, primary, frames });
    for (const [tf, msg] of Object.entries(fetchErrors)) {
      result.frames[tf] = { timeframe: tf, error: msg };
    }
    const resolved = marketData.resolveSymbol(raw);
    res.json({
      success: true,
      symbol: raw,
      canonical: marketData.canonicalSymbol(raw),
      resolved,
      // The feed that served the primary timeframe (after any fallback), plus
      // each frame's, since one frame can fall back while the others do not.
      source: sources[primary] || Object.values(sources)[0],
      sources,
      order: tfs,
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ error: 'Analysis failed', details: e.message });
  }
});

module.exports = router;
