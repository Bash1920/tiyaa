// Per-signal confirmation checklist.
//
// Not generic trading advice — every threshold here comes from the measurement
// runs recorded in TRADING-CHECKLIST.md and SIGNAL-CHECKLIST.md. Where a cell
// (instrument × timeframe × engine) was actually measured, the checklist quotes
// that cell's real net R and win rate rather than guessing.
//
// Verdicts: 'pass' | 'warn' | 'fail' | 'manual'
// A 'fail' means the measured evidence is against taking this trade.

// ---------------------------------------------------------------------------
// Measured cells: net R after 0.10% round trip, and win rate.
// 1000 bars/cell, entry next-bar open, 12 bars to resolve, measured 9 Aug 2026.
// A missing cell is UNKNOWN, not neutral — the checklist says so.
const CELLS = {
  '15m': {
    crt:   { ETH:[-0.756,35.3], SOL:[-0.784,34.4], BNB:[-0.644,33.7], XRP:[-0.596,39.1],
             GOLD:[-0.577,40.3], NIFTY:[-0.908,34.3] },
    rules: { ETH:[-0.471,35.8], SOL:[-0.437,34.0], BNB:[-0.617,31.6], XRP:[-0.575,30.3],
             GOLD:[-0.590,31.9], NIFTY:[-0.671,33.4] },
  },
  '1h': {
    crt:   { BTC:[-0.364,41.0], ETH:[-0.185,42.7], SOL:[-0.130,45.2], BNB:[-0.233,46.0],
             XRP:[-0.131,47.4], GOLD:[-0.558,30.8], NIFTY:[-0.399,41.0] },
    rules: { BTC:[-0.209,35.1], ETH:[ 0.000,41.1], SOL:[-0.204,35.1], BNB:[-0.204,36.0],
             XRP:[-0.258,33.1], GOLD:[-0.045,42.3], NIFTY:[-0.112,39.2] },
  },
  '4h': {
    crt:   { BTC:[-0.214,39.5], ETH:[-0.050,40.5], SOL:[-0.084,39.9], BNB:[-0.020,45.0],
             XRP:[-0.069,38.7], DOGE:[-0.093,39.6], ADA:[-0.224,36.2], LINK:[-0.154,39.5],
             GOLD:[-0.053,44.4], NIFTY:[-0.495,32.7] },
    rules: { BTC:[-0.198,32.6], ETH:[-0.094,34.6], SOL:[-0.097,34.3], BNB:[ 0.026,40.2],
             XRP:[-0.116,35.9], DOGE:[-0.209,31.6], ADA:[-0.081,36.1], LINK:[-0.039,37.3],
             GOLD:[-0.111,35.1], NIFTY:[-0.107,36.0] },
  },
  '1d': {
    crt:   { BTC:[ 0.114,48.6], ETH:[ 0.219,49.8], SOL:[ 0.060,48.2], BNB:[ 0.041,46.5],
             XRP:[-0.016,45.6], DOGE:[ 0.093,50.2], ADA:[ 0.049,49.6], LINK:[-0.058,43.2],
             GOLD:[ 0.059,47.2], NIFTY:[-0.189,38.0] },
    rules: { BTC:[-0.052,36.0], ETH:[ 0.029,39.4], SOL:[-0.018,36.8], BNB:[ 0.013,38.8],
             XRP:[-0.081,34.5], DOGE:[ 0.018,39.3], ADA:[-0.016,36.8], LINK:[-0.126,33.2],
             GOLD:[ 0.015,37.6], NIFTY:[ 0.045,39.4] },
  },
};

// Timeframe verdicts from the engine totals across all instruments.
const TF_TOTALS = {
  '15m': { crt: -0.532, rules: -0.375,
           note: 'every measured 15m cell is worse than the same instrument at 1h' },
  '1h':  { crt: -0.532, rules: -0.375,
           note: 'both engines reliably negative here; CI entirely below zero' },
  '4h':  { crt: -0.135, rules: -0.102,
           note: 'better than 1h, still reliably negative on both engines' },
  '1d':  { crt:  0.042, rules: -0.017,
           note: 'the best timeframe measured — CRT turns positive here (+0.042R), '
               + 'rules does not (-0.017R)' },
};

const FEE_ROUND_TRIP = 0.0010;   // keep in step with ml/measure.py

/** Reduce any spelling of an instrument to the base the map is keyed on. */
function baseSymbol(symbol) {
  const raw = String(symbol || '').toUpperCase();
  if (/BANKNIFTY|NSEBANK/.test(raw)) return 'BANKNIFTY';
  if (/NIFTY|NSEI/.test(raw)) return 'NIFTY';
  if (/XAU|GOLD|GC=F|PAXG/.test(raw)) return 'GOLD';

  let s = raw.split(':').pop()          // BINANCE:BTCUSDT -> BTCUSDT
             .replace(/[-/^]/g, '')     // BTC-USD -> BTCUSD
             .replace(/\.(NS|BO)$/, '') // RELIANCE.NS -> RELIANCE
             .replace(/=[FX]$/, '');    // CL=F -> CL
  // Longest quote currency first, or BTCUSDT would strip to BTCU.
  s = s.replace(/(USDT|USDC|FDUSD|BUSD|USD|INR|EUR)$/, '');
  return s || raw;
}

function item(id, label, verdict, detail) {
  return { id, label, verdict, detail };
}

/**
 * @param {object} sig  engine result: signal, entry_price, stop_loss, target_price
 * @param {string} symbol
 * @param {string} timeframe
 * @param {string} engine
 */
function build(sig, symbol, timeframe, engine) {
  const items = [];
  const base = baseSymbol(symbol);
  const side = sig?.signal;

  // ---- 1. is there anything to confirm --------------------------------
  if (side !== 'BUY' && side !== 'SELL') {
    return {
      symbol: base, timeframe, engine, score: null, verdict: 'none',
      headline: 'No signal to confirm',
      items: [item('signal', 'Engine produced a directional signal', 'fail',
                   `${side || 'HOLD'} — nothing to check`)],
    };
  }

  // ---- 2. timeframe: the biggest measured lever -----------------------
  // The verdict comes from THIS engine's number on this timeframe, not the
  // timeframe's reputation. 1d is the best timeframe overall and rules still
  // loses on it; saying "pass" there would be flattering the wrong thing.
  const tf = TF_TOTALS[timeframe];
  if (tf && typeof tf[engine] === 'number') {
    const net = tf[engine];
    const v = net > 0 ? 'pass' : net > -0.15 ? 'warn' : 'fail';
    items.push(item('timeframe', `Timeframe ${timeframe} with ${engine}`, v,
      `${net >= 0 ? '+' : ''}${net.toFixed(3)}R net across all instruments — ${tf.note}`));
  } else {
    items.push(item('timeframe', `Timeframe ${timeframe}`, 'warn', 'never measured'));
  }

  // ---- 3. this exact cell ---------------------------------------------
  const cell = CELLS[timeframe]?.[engine]?.[base];
  if (cell) {
    const [net, win] = cell;
    const v = net > 0 ? 'pass' : net > -0.15 ? 'warn' : 'fail';
    items.push(item('cell', `${base} on ${timeframe} with ${engine}`, v,
      `measured ${net >= 0 ? '+' : ''}${net.toFixed(3)}R net at ${win.toFixed(1)}% win rate`));
  } else {
    items.push(item('cell', `${base} on ${timeframe} with ${engine}`, 'warn',
      'this combination was never measured — unknown, not neutral'));
  }

  // ---- 4. stop width vs the fee: the arithmetic that decides -----------
  const entry = Number(sig.entry_price);
  const stop = Number(sig.stop_loss);
  const target = Number(sig.target_price);
  let stopPct = null, feeR = null;
  if (entry > 0 && Number.isFinite(stop)) {
    stopPct = (Math.abs(entry - stop) / entry) * 100;
    feeR = (FEE_ROUND_TRIP * entry) / Math.abs(entry - stop);
    const v = stopPct >= 1.0 ? 'pass' : stopPct >= 0.5 ? 'warn' : 'fail';
    items.push(item('stop_width', `Stop is ${stopPct.toFixed(2)}% from entry`, v,
      `fee costs ${feeR.toFixed(3)}R before the trade moves. Cost in R = fee% ÷ stop%. `
      + `Under 1% and the fee is the trade.`));
  } else {
    items.push(item('stop_width', 'Stop width', 'fail', 'no stop on this signal'));
  }

  // ---- 5. does the reward clear the toll ------------------------------
  if (Number.isFinite(target) && Number.isFinite(stop) && entry > 0) {
    const rr = Math.abs(target - entry) / Math.abs(entry - stop);
    const netBest = feeR != null ? rr - feeR : rr;
    const v = rr >= 1.5 && netBest >= 1.0 ? 'pass' : rr >= 1.0 ? 'warn' : 'fail';
    items.push(item('rr', `Reward:risk ${rr.toFixed(2)} : 1`, v,
      feeR != null
        ? `a win nets ${netBest.toFixed(2)}R after the fee, a loss costs ${(1 + feeR).toFixed(2)}R`
        : 'fee unknown'));
  }

  // ---- 6. regime, where the engine reports it -------------------------
  if (sig.regime) {
    const dead = String(sig.regime).toLowerCase() === 'dead';
    items.push(item('regime', `Regime: ${sig.regime}`, dead ? 'fail' : 'pass',
      dead ? 'nothing is moving; the stop gets hit by noise' : 'market is moving enough to trade'));
  }

  // ---- 7. what the machine cannot check -------------------------------
  items.push(item('fee_real', 'Your real round-trip fee is ≤ 0.10%', 'manual',
    'every number above assumes 0.10%. At 0.20% they roughly double against you.'));
  items.push(item('paper', 'This is paper, not money', 'manual',
    'no engine here has cleared 200+ resolved signals with a net CI clearing zero'));
  items.push(item('logged', 'Logged for later measurement', 'manual',
    'the rules engine survived 13,500 losing signals because nobody counted'));

  const fails = items.filter(i => i.verdict === 'fail').length;
  const warns = items.filter(i => i.verdict === 'warn').length;
  const verdict = fails ? 'no' : warns ? 'caution' : 'ok';

  return {
    symbol: base, timeframe, engine, verdict,
    headline: fails
      ? `${fails} check${fails > 1 ? 's' : ''} failed — the evidence is against this trade`
      : warns
        ? `${warns} caution${warns > 1 ? 's' : ''} — proceed only if you accept them`
        : 'All measured checks pass',
    stop_pct: stopPct, fee_r: feeR,
    items,
  };
}

module.exports = { build, baseSymbol, CELLS, TF_TOTALS };
