// Bridges Node and the Python analysis engine. Payload goes over stdin
// (argv has size limits; 200 candles of JSON does not fit reliably).
const { spawn } = require('child_process');
const path = require('path');
const db = require('./db');
const marketData = require('./marketData');
const timing = require('./signalTiming');

const ML_DIR = path.join(__dirname, '..', '..', 'ml');
const PYTHON_BIN = process.env.PYTHON_BIN || path.join(ML_DIR, 'venv', 'bin', 'python');
const SCRIPT = path.join(ML_DIR, 'analyze_chart.py');

function runPythonAnalysis(symbol, timeframe, data, engine) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON_BIN, [SCRIPT], { cwd: ML_DIR });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('analysis timed out after 60s'));
    }, 60_000);

    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        // The engine writes a JSON {signal:"ERROR", reason} to STDOUT and then
        // exits 1. Reading only stderr threw away the one useful sentence and
        // surfaced "analysis exited 1" — which says nothing about what failed.
        let detail = err.trim();
        try {
          const parsed = JSON.parse(out);
          if (parsed?.reason) detail = parsed.reason;
        } catch { /* not JSON — fall back to stderr */ }
        return reject(new Error(detail || `analysis exited ${code}`));
      }
      try { resolve(JSON.parse(out)); }
      catch { reject(new Error(`unreadable analysis output: ${out.slice(0, 200)}`)); }
    });
    proc.stdin.end(JSON.stringify({ symbol, timeframe, data, engine }));
  });
}

// How long the levels stay meaningful. Without it a signal from six hours ago
// looks identical to one printed on this bar.
function withTiming(result) {
  if (timing.isTrackable(result)) {
    Object.assign(result, timing.computeValidity(result.timeframe));
    const e = timing.enrich({ ...result, signal_type: result.signal }, Date.now());
    result.freshness = e.freshness;
    result.bars_left = e.bars_left;
    result.ms_left = e.ms_left;
    result.valid_until_iso = e.valid_until_iso;
  }
  return result;
}

async function analyzeSymbol(symbol, timeframe = '1h', lookback = 200, engine = 'smc') {
  const candles = await marketData.fetchCandles(symbol, timeframe, lookback);
  if (candles.length < 20) throw new Error(`insufficient data: ${candles.length} candles`);

  const result = withTiming(await runPythonAnalysis(symbol, timeframe, candles, engine));

  // Store under one canonical name per instrument so history shows a single BTC
  // rather than one row per spelling of it.
  try {
    db.storeSignal({ ...result, symbol: marketData.canonicalSymbol(symbol) });
  } catch (e) {
    console.error('signal store failed:', e.message);
  }
  return result;
}

// Analyse caller-supplied candles without fetching.
async function analyzeRawData(symbol, timeframe, data) {
  const result = withTiming(await runPythonAnalysis(symbol, timeframe, data));
  try { db.storeSignal(result); } catch (e) { console.error('signal store failed:', e.message); }
  return result;
}

module.exports = { analyzeSymbol, analyzeRawData, runPythonAnalysis, withTiming };
