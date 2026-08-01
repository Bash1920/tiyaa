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
  return result;
}

// ---------------------------------------------------------------------------
// LLM entry source, run head-to-head with the rule engine.
//
// The comparison is only meaningful if EVERYTHING except the decision is held
// constant, so this deliberately reuses the rule run rather than fetching its
// own data: same candles, same bar, same ATR, same exit arithmetic, same
// validity window, same integrity check. The single difference is who chose the
// direction. Anything else would leave the result unattributable.
//
// Stored as its own row under model_version 'llm:<model>' — that is what makes
// the per-engine dedupe and the engine-comparison query work.
// ---------------------------------------------------------------------------
const llmSignal = require('./llmSignal');

function levelsFromAtr(side, entry, atr, stopMult, targetMult) {
  if (side === 'BUY') return { target: entry + targetMult * atr, stop: entry - stopMult * atr };
  if (side === 'SELL') return { target: entry - targetMult * atr, stop: entry + stopMult * atr };
  return { target: entry * 1.01, stop: entry * 0.99 };
}

async function analyzeSymbolWithLlm(symbol, timeframe = '1h', lookback = 200, provider) {
  // Rule run first: it supplies the candles, ATR and exit multiples the LLM
  // signal must inherit for the comparison to be like-for-like.
  const rules = await analyzeSymbol(symbol, timeframe, lookback);
  const candles = await marketData.fetchCandles(symbol, timeframe, lookback);

  const atr = rules.indicators?.atr;
  if (!atr || atr <= 0 || !rules.entry_price) throw new Error('no usable ATR/entry from the rule run');

  // Anchor to the entry ALREADY STORED for this bar, if there is one.
  //
  // The rule engine stores once per bar, on whichever refresh happened to run
  // first; this LLM call arrives later in the same bar at a different price. If
  // each kept its own entry the head-to-head would compare two trades opened
  // minutes and dozens of points apart, and any difference would be partly the
  // entry rather than the decision. Sharing the stored entry keeps the only
  // variable the direction.
  const canon = marketData.canonicalSymbol(symbol);
  const tfMs = timing.tfMs(timeframe);
  const barTime = Math.floor(Date.now() / tfMs) * tfMs;
  const stored = db.getBarSignal(canon, timeframe, barTime, 'rules-v1');
  const entry = stored?.entry_price ?? rules.entry_price;

  // Recover the active exit multiples from the rule signal itself, so a change
  // of exit profile automatically applies to both engines. Measured against the
  // rule run's own entry — not the shared one — or a stale anchor would distort
  // the multiples.
  const stopMult = Math.abs(rules.entry_price - rules.stop_loss) / atr;
  const targetMult = Math.abs(rules.target_price - rules.entry_price) / atr;

  const d = await llmSignal.getDirection({
    symbol, timeframe, candles, indicators: rules.indicators, provider,
  });

  const { target, stop } = levelsFromAtr(d.signal, entry, atr, stopMult, targetMult);
  const dp = entry >= 1000 ? 2 : entry >= 1 ? 5 : 8;
  const round = (x) => (Number.isFinite(x) ? +x.toFixed(dp) : null);

  const result = {
    symbol: rules.symbol,
    timestamp: rules.timestamp,
    signal: d.signal,
    confidence: d.confidence,
    reason: d.reason,
    entry_price: entry,
    target_price: round(target),
    stop_loss: round(stop),
    risk_reward_ratio: +(targetMult / stopMult).toFixed(3),
    timeframe,
    indicators: rules.indicators,
    patterns_detected: rules.patterns_detected,
    market_state: rules.market_state,
    levels: rules.levels,
    model_version: d.model_version,
    exit_profile: rules.exit_profile,
    llm_provider: d.provider,
    llm_usage: d.usage,
  };

  withTiming(result); // must precede the store — it attaches the verdict
  try {
    db.storeSignal({ ...result, symbol: marketData.canonicalSymbol(symbol) });
  } catch (e) { console.error('llm signal store failed:', e.message); }

  const resolved = marketData.resolveSymbol(symbol);
  const source = marketData.isCrypto(resolved) ? 'binance' : 'yahoo';
  result.integrity = signalIntegrity.checkSignal(result, candles, source, resolved);

  // The comparison partner is the STORED rule row, not the fresh run. The fresh
  // run re-prices at the current close, so mid-bar it can sit a long way from
  // the entry the LLM was anchored to — returning it would show a pair that is
  // not the pair being scored, and the head-to-head query would reject it.
  const partner = stored ? {
    signal: stored.signal_type,
    confidence: stored.confidence,
    reason: stored.reason,
    entry_price: stored.entry_price,
    target_price: stored.target_price,
    stop_loss: stored.stop_loss,
    risk_reward_ratio: stored.risk_reward_ratio,
    timeframe: stored.timeframe,
    from_stored_bar: true,
  } : { ...rules, from_stored_bar: false };

  return {
    llm: result,
    rules: partner,
    // Reported so the caller can see whether the fresh rule read has since
    // diverged from the stored one this bar.
    rules_now: { signal: rules.signal, confidence: rules.confidence, entry_price: rules.entry_price },
    agree: result.signal === partner.signal,
  };
}

module.exports = { analyzeSymbol, analyzeRawData, analyzeSymbolWithLlm };
