// Bridges Node and the Python analysis engine. Payload goes over stdin
// (argv has size limits; 200 candles of JSON does not fit reliably).
const { spawn } = require('child_process');
const path = require('path');
const db = require('./db');
const marketData = require('./marketData');

const ML_DIR = path.join(__dirname, '..', '..', 'ml');
const PYTHON_BIN = process.env.PYTHON_BIN || path.join(ML_DIR, 'venv', 'bin', 'python');
const SCRIPT = path.join(ML_DIR, 'analyze_chart.py');

function runPythonAnalysis(symbol, timeframe, data) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON_BIN, [SCRIPT], { cwd: ML_DIR });
    let out = '', err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('analysis timed out after 30s'));
    }, 30_000);

    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        reject(new Error(`python exited ${code}: ${err || out || 'no output'}`));
      }
    });

    proc.stdin.write(JSON.stringify({ symbol, timeframe, data }));
    proc.stdin.end();
  });
}

const timing = require('./signalTiming');
const { buildConfirmation } = require('./confirmation');
const { buildRiskProfile } = require('./riskProfile');
const signalIntegrity = require('./signalIntegrity');
const { buildTrendPanel } = require('./trendPanel');

// Attach validity window + freshness + confirmation checklist to a
// just-generated signal so the UI can show timing and the confluence score.
function withTiming(result) {
  if (timing.isTrackable(result)) {
    const v = timing.computeValidity(result.timeframe);
    Object.assign(result, v);
    const e = timing.enrich({ ...result, signal_type: result.signal }, Date.now());
    result.freshness = e.freshness;
    result.bars_left = e.bars_left;
    result.ms_left = e.ms_left;
    result.valid_until_iso = e.valid_until_iso;
  }
  result.confirmation = buildConfirmation(result);
  // Risk/reward magnitudes and the sizing arithmetic. Attached to every
  // directional signal because the ratio alone (fixed at 2.0 by the exit
  // profile) says nothing about how much is actually at stake on THIS trade.
  result.risk = buildRiskProfile(result);
  return result;
}

async function analyzeSymbol(symbol, timeframe = '5m', lookback = 200) {
  const candles = await marketData.fetchCandles(symbol, timeframe, lookback);
  if (candles.length < 20) throw new Error(`insufficient data: ${candles.length} candles`);
  const result = await runPythonAnalysis(symbol, timeframe, candles);
  // Store under one canonical name per instrument so the record, the
  // per-candle dedupe and history lookups all see a single BTC, not six.
  // result.symbol keeps whatever the user typed, for display.
  // withTiming FIRST: it attaches the confirmation checklist, and the store
  // persists the verdict. Storing before it ran wrote a null verdict on every
  // row, which is exactly the gap that made the gate unmeasurable.
  withTiming(result);
  try {
    db.storeSignal({ ...result, symbol: marketData.canonicalSymbol(symbol) });
  } catch (e) { console.error('signal store failed:', e.message); }
  // Self-check the finished signal. Observation only — never alters the signal.
  const resolved = marketData.resolveSymbol(symbol);
  const source = marketData.isCrypto(resolved) ? 'binance' : 'yahoo';
  result.integrity = signalIntegrity.checkSignal(result, candles, source, resolved);
  // Every trend read the engine computed, gathered for display. Observation
  // only — buildTrendPanel never touches the signal or the verdict.
  result.trend_panel = buildTrendPanel(result, candles);
  if (!result.integrity.ok) {
    console.error(`INTEGRITY [${symbol} ${timeframe}]`,
      result.integrity.issues.filter((i) => i.severity === 'critical').map((i) => i.code).join(','));
  }
  return result;
}

// Analyze caller-provided candles (e.g. extracted by the extension) without fetching.
async function analyzeRawData(symbol, timeframe, data) {
  const result = await runPythonAnalysis(symbol, timeframe, data);
  withTiming(result); // must precede the store — it attaches the verdict
  try { db.storeSignal(result); } catch (e) { console.error('signal store failed:', e.message); }
  result.integrity = signalIntegrity.checkSignal(result, data, 'caller');
  result.trend_panel = buildTrendPanel(result, data);
  return result;
}

module.exports = { analyzeSymbol, analyzeRawData };
