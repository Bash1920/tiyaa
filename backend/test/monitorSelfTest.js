// Self-test for the signal bug monitor.
//
// A bug checker that never catches anything is worse than none — it manufactures
// confidence. This plants a known defect of each class and asserts the monitor
// reports it, and asserts a clean signal reports nothing.
//
//   node backend/test/monitorSelfTest.js

const { checkSignal } = require('../services/signalIntegrity');

const now = Date.now();
const H = 3600e3;
const closedCandles = [...Array(200)].map((_, i) => ({
  time: now - (200 - i) * H, open: 100, high: 101, low: 99, close: 100, volume: 1,
}));

const base = {
  signal: 'BUY', confidence: 70, timeframe: '1h',
  entry_price: 100, target_price: 104, stop_loss: 98,
  risk_reward_ratio: 2, exit_profile: 'legacy', valid_until: now + H,
  indicators: { rsi: 55, macd: 1, macd_signal: 0, sma_20: 101, sma_50: 100, atr: 2 },
  confirmation: {
    verdict: 'consider', score: 5, max: 7,
    checks: [
      { label: 'Trend alignment', pass: true, detail: 'uptrend' },
      { label: 'MACD confirms', pass: true },
      { label: 'RSI not contrarian', pass: true },
      { label: 'Pattern present', pass: true },
      { label: 'Timing is fresh', pass: true },
      { label: 'Directional signal', pass: false },
      { label: 'Confidence >= 60%', pass: false },
    ],
  },
};

const clone = (o) => JSON.parse(JSON.stringify(o));
let failures = 0;

// expect = the code that MUST appear, or null meaning "report no DEFECT".
//
// Two different questions, so two different filters. A planted defect must be
// REPORTED at any severity — trend_coin_flip is deliberately info-severity (a
// ranging market is not a malfunction) and must still be caught. The control,
// though, only has to be free of defects; info-level context is expected on a
// clean signal and must not fail it.
const DEFECT = (i) => i.severity !== 'info';

function t(name, mutate, expect, candles) {
  const sig = clone(base);
  mutate(sig);
  const res = checkSignal(sig, candles || closedCandles, 'binance', 'BTCUSDT');
  const all = res.issues.map((i) => i.code);
  const defects = res.issues.filter(DEFECT).map((i) => i.code);
  const ok = expect === null ? defects.length === 0 : all.includes(expect);
  if (!ok) failures++;
  const shown = expect === null ? defects : all;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(36)} -> [${shown.join(', ')}]`);
}

console.log('\n  control — a sound signal must produce NO findings');
t('clean signal', () => {}, null);

console.log('\n  planted defects — each must be caught');
t('forming bar in feed', () => {}, 'forming_bar',
  [...closedCandles, { time: now - 600e3, open: 100, high: 101, low: 99, close: 100, volume: 1 }]);
t('counter-trend TAKE', (s) => {
  s.confirmation.verdict = 'take';
  s.confirmation.checks[0].pass = false;
  s.confirmation.score = 4;
}, 'counter_trend_take');
t('score disagrees with checklist', (s) => { s.confirmation.score = 99; }, 'score_mismatch');
t('target/stop wrong side of entry', (s) => { s.target_price = 96; }, 'levels_geometry');
t('R:R lies about itself', (s) => { s.risk_reward_ratio = 5; }, 'rr_mismatch');
t('stop equals entry', (s) => { s.stop_loss = 100; }, 'zero_risk');
t('exit profile mismatch', (s) => {
  s.stop_loss = 95; s.target_price = 110; s.risk_reward_ratio = 2;
}, 'exit_profile_mismatch');
t('SMA20 == SMA50 coin flip', (s) => { s.indicators.sma_20 = 100.01; }, 'trend_coin_flip');
t('RSI outside 0-100', (s) => { s.indicators.rsi = 140; }, 'rsi_range');
t('entry vs feed = wrong instrument', (s) => {
  s.entry_price = 28; s.target_price = 29; s.stop_loss = 27; s.risk_reward_ratio = 1;
}, 'price_outlier');

t('contradictory patterns on one bar', (s) => {
  s.patterns_detected = ['Hammer', 'Shooting Star'];
}, 'contradictory_patterns');
t('every pattern opposes the signal', (s) => {
  s.signal = 'BUY';
  s.patterns_detected = ['Shooting Star', 'Evening Star'];
}, 'pattern_opposes_signal');

// SMA cross says up while price fell over both lookbacks — the 3 Aug case.
t('trend check lags actual price', (s) => {
  s.indicators.sma_20 = 101; s.indicators.sma_50 = 100;   // cross says UP
}, 'trend_lags_price', [...Array(200)].map((_, i) => ({
  // a steadily FALLING series, so 24h and 72h price change are both negative
  time: now - (200 - i) * H, open: 100, high: 101, low: 99,
  close: 200 - i * 0.5, volume: 1,
})));

console.log('\n  false positives — these must NOT be reported as defects');
// A HOLD carries reference levels that do not follow the ATR multiples. Checking
// them flagged every HOLD as defective until this was fixed.
t('HOLD with non-ATR reference levels', (s) => {
  s.signal = 'HOLD';
  s.confidence = 50;
  s.entry_price = 100; s.target_price = 118.67; s.stop_loss = 81.33;
  s.confirmation = { verdict: 'no-setup', score: 0, max: 1, checks: [{ label: 'Directional signal', pass: false }] };
}, null);

// ---- cross-venue price verification -------------------------------------
// Lives in its own service because it makes a network call. The point of it is
// the case the in-feed check structurally cannot catch: a feed that is
// coherently wrong, e.g. the whole instrument being the wrong one.
const { crossCheck } = require('../services/venueCheck');

(async () => {
  console.log('\n  cross-venue price check (needs network)');
  // The live price must come from OUR feed, not a literal. An earlier version
  // hardcoded 62781 as "the real BTC price"; BTC moved 1.6% and the test began
  // failing on the passage of time rather than on a defect. The invariant being
  // tested is "our feed agrees with an independent venue" — so fetch ours.
  let livePrice = null;
  try {
    const { fetchCandles } = require('../services/marketData');
    const c = await fetchCandles('BTC-USD', '1h', 2);
    livePrice = c[c.length - 1].close;
  } catch { /* handled as a skip below */ }

  const cases = [
    [livePrice, true,  'our live BTC price agrees with Coinbase', 'BTC-USD'],
    [28,        false, 'a $28 Bitcoin is caught',                 'BTC-USD'],
    [24589,     null,  'no reference configured -> not checked',  'NIFTY'],
  ].map(([px, want, name, sym]) => [sym, px, want, name]);
  for (const [sym, px, want, name] of cases) {
    if (px == null) { console.log(`  SKIP  ${name.padEnd(36)} (could not fetch a live price)`); continue; }
    let got;
    try {
      const r = await crossCheck(sym, px);
      got = r === null ? null : r.ok;
    } catch { got = 'threw'; }
    // ok === null means the reference was unreachable; that is not a failure of
    // the code under test, so it is reported and skipped rather than failed.
    if (want !== null && got === null) {
      console.log(`  SKIP  ${name.padEnd(36)} (reference unreachable)`);
      continue;
    }
    const ok = got === want;
    if (!ok) failures++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(36)} -> ok=${got}`);
  }

  console.log(failures ? `\n  ${failures} FAILED\n` : '\n  all passed\n');
  process.exit(failures ? 1 : 0);
})();
