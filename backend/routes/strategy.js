// No-code strategy builder — compose rules, backtest them net of cost.
//
// This is the piece the signal side of the app was missing. Everything else
// here tells you what the engine thinks RIGHT NOW; this tells you whether a set
// of rules has ever been worth following.
//
// It deliberately makes it HARD to conclude something works. The gate lives in
// ml/strategy_backtest.py and requires sample size, a confidence interval
// clearing zero NET of fees, and out-of-sample agreement. Six ideas that looked
// good in-sample this week failed exactly those conditions.
//
// It does NOT place orders. There is no broker integration and none is planned.

const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const router = express.Router();

const marketData = require('../services/marketData');

const ML_DIR = path.join(__dirname, '..', '..', 'ml');
const PYTHON_BIN = process.env.PYTHON_BIN || path.join(ML_DIR, 'venv', 'bin', 'python');
const SCRIPT = path.join(ML_DIR, 'strategy_backtest.py');

// Fields and operators the builder exposes. Served to the UI so the form and
// the engine can never drift apart — a field listed here but unknown to Python
// would fail loudly on the first run rather than silently never matching.
const FIELDS = [
  { key: 'rsi', label: 'RSI', hint: '0-100. Below 30 is oversold, above 70 overbought.' },
  { key: 'macd_hist', label: 'MACD histogram', hint: 'MACD minus its signal line. Positive = bullish momentum.' },
  { key: 'sma20_vs_sma50_pct', label: 'SMA20 vs SMA50 (%)', hint: 'Positive = fast average above slow. Lags badly in a turn.' },
  { key: 'price_vs_sma20_pct', label: 'Price vs SMA20 (%)', hint: 'How far price sits from its 20-bar average.' },
  { key: 'atr_pct', label: 'ATR (% of price)', hint: 'Volatility. Also sets your cost in R — low ATR means expensive trades.' },
  { key: 'bb_pos', label: 'Bollinger position', hint: '0 = lower band, 1 = upper band.' },
  { key: 'roc_24', label: 'Price change, 24 bars (%)', hint: 'What the chart actually did recently.' },
  { key: 'roc_72', label: 'Price change, 72 bars (%)', hint: 'Longer-run direction.' },
];
const OPERATORS = ['<', '<=', '>', '>='];

const MAX_SYMBOLS = 6;
const BARS = 1000;   // the keyless Binance/Yahoo ceiling

function runBacktest(spec, series, mode) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON_BIN, [SCRIPT], { cwd: ML_DIR });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('backtest timed out after 120s — try fewer symbols'));
    }, 120000);

    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim() || `backtest exited ${code}`));
      try { resolve(JSON.parse(out)); }
      catch { reject(new Error(`unreadable backtest output: ${out.slice(0, 200)}`)); }
    });
    proc.stdin.write(JSON.stringify({ spec, series, mode }));
    proc.stdin.end();
  });
}

// GET /api/v1/strategy/fields — what the builder can express
router.get('/fields', (_req, res) => {
  res.json({ success: true, fields: FIELDS, operators: OPERATORS, max_symbols: MAX_SYMBOLS });
});

// POST /api/v1/strategy/backtest
router.post('/backtest', async (req, res) => {
  try {
    const spec = req.body || {};
    const symbols = (spec.symbols || []).slice(0, MAX_SYMBOLS);
    const timeframe = spec.timeframe || '4h';
    if (!symbols.length) throw new Error('pick at least one symbol');
    if (!(spec.entry || []).length) throw new Error('add at least one entry condition');

    // Fetch each symbol independently — one bad symbol must not sink the run,
    // and the response says which ones were skipped rather than quietly
    // reporting a result computed on fewer instruments than were asked for.
    const series = {};
    const skipped = [];
    await Promise.all(symbols.map(async (s) => {
      try {
        const c = await marketData.fetchCandles(s, timeframe, BARS);
        if (c.length < 120) { skipped.push(`${s} (only ${c.length} bars)`); return; }
        series[s] = c;
      } catch (e) { skipped.push(`${s} (${e.message})`); }
    }));
    if (!Object.keys(series).length) {
      throw new Error(`no usable data. ${skipped.join('; ')}`);
    }

    const result = await runBacktest(spec, series);
    if (!result.ok) throw new Error(result.error || 'backtest failed');

    res.json({
      success: true,
      timeframe,
      symbols_tested: Object.keys(series),
      symbols_skipped: skipped,
      bars_per_symbol: BARS,
      ...result,
    });
  } catch (e) {
    res.status(400).json({ success: false, error: 'Backtest failed', details: e.message });
  }
});

// POST /api/v1/strategy/signal — does this strategy fire RIGHT NOW?
//
// Deliberately the same engine and the same field definitions as the backtest.
// A separate live path is how a strategy comes to mean one thing when tested and
// another when traded.
router.post('/signal', async (req, res) => {
  try {
    const spec = req.body || {};
    const symbols = (spec.symbols || []).slice(0, MAX_SYMBOLS);
    const timeframe = spec.timeframe || '4h';
    if (!symbols.length) throw new Error('pick at least one symbol');
    if (!(spec.entry || []).length) throw new Error('add at least one entry condition');

    const series = {};
    const skipped = [];
    await Promise.all(symbols.map(async (s) => {
      try {
        // 200 bars is plenty to settle every indicator; no need for the full
        // history a backtest wants.
        const c = await marketData.fetchCandles(s, timeframe, 250);
        if (c.length < 120) { skipped.push(`${s} (only ${c.length} bars)`); return; }
        series[s] = c;
      } catch (e) { skipped.push(`${s} (${e.message})`); }
    }));
    if (!Object.keys(series).length) throw new Error(`no usable data. ${skipped.join('; ')}`);

    const result = await runBacktest(spec, series, 'signal');
    if (!result.ok) throw new Error(result.error || 'evaluation failed');
    const firing = (result.signals || []).filter((s) => s.fires);

    res.json({
      success: true,
      timeframe,
      checked_at: new Date().toISOString(),
      firing_count: firing.length,
      signals: result.signals,
      symbols_skipped: skipped,
      note: 'Evaluated on the last CLOSED bar. A firing strategy means the rules you wrote are '
          + 'currently true — it is not a recommendation, and a strategy that failed its backtest '
          + 'gate is no better for having fired.',
    });
  } catch (e) {
    res.status(400).json({ success: false, error: 'Signal evaluation failed', details: e.message });
  }
});

module.exports = router;
