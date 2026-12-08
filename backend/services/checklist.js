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
// 1000 bars/cell, entry next-bar open, 12 bars to resolve.
// 15m / 1h measured 9 Aug 2026. 4h / 1d RE-measured 7 Dec 2026 on fresh data
// (whole 1000-bar window, not split — see TF_TOTALS for the out-of-sample read).
// A missing cell is UNKNOWN, not neutral — the checklist says so.
const CELLS = {
  '15m': {
    rules: { ETH:[-0.471,35.8], SOL:[-0.437,34.0], BNB:[-0.617,31.6], XRP:[-0.575,30.3],
             GOLD:[-0.590,31.9], NIFTY:[-0.671,33.4] },
  },
  '1h': {
    rules: { BTC:[-0.209,35.1], ETH:[ 0.000,41.1], SOL:[-0.204,35.1], BNB:[-0.204,36.0],
             XRP:[-0.258,33.1], GOLD:[-0.045,42.3], NIFTY:[-0.112,39.2] },
  },
  '4h': {
    rules: { BTC:[-0.279,29.4], ETH:[-0.161,32.1], SOL:[-0.071,36.0], BNB:[-0.246,29.7],
             XRP:[-0.113,34.9], DOGE:[-0.106,34.8], ADA:[-0.041,37.2], LINK:[ 0.019,38.5],
             GOLD:[-0.057,36.9], NIFTY:[-0.106,37.5] },
  },
  '1d': {
    rules: { BTC:[-0.111,33.5], ETH:[ 0.048,40.4], SOL:[-0.076,35.0], BNB:[-0.014,37.5],
             XRP:[-0.064,35.4], DOGE:[ 0.018,39.1], ADA:[ 0.009,36.2], LINK:[-0.061,35.2],
             GOLD:[ 0.051,39.0], NIFTY:[ 0.022,38.6] },
  },
};

// Timeframe verdicts from the engine totals across all instruments.
// `oos` = for rules, trades entered after 9 Aug 2026, data the August run never
// saw; for smc, the most recent 30% of each instrument's history.
// Where it exists the verdict uses the WORSE of the two: a backtest that
// fails on fresh data has not earned a pass.
//
// SMC measured 8 Dec 2026 with the Strategy Lab backtester (webui/lab), same
// entry/stop/fee rules as above but 30 bars to resolve and LONG history, because
// it trades rarely: BTC ETH SOL BNB XRP GOLD EURUSD GBPUSD NIFTY, up to 20,000
// bars each (15m from May 2026, 1h from Aug 2024, 4h from Jun 2021, 1d from 2018).
// No instrument reached 30 trades on any timeframe, so there are no per-
// instrument SMC cells: the checklist reports them as unknown. NIFTY gave none
// (1000 bars is all the backend serves). 5m not measured.
const TF_TOTALS = {
  '15m': { smc: -0.133, rules: -0.375, oos: { smc: -0.231 },
           note: 'SMC: 106 trades, 41% wins, CI -0.48 .. +0.22; about break-even on crypto (-0.003R), '
               + 'forex loses heavily at a 0.10% cost. Rules: every measured 15m cell is worse than 1h' },
  '1h':  { smc: -0.346, rules: -0.375, oos: { smc: -0.160 },
           note: 'SMC: 108 trades, 27% wins, CI -0.65 .. -0.03, reliably negative; rules also negative' },
  '4h':  { smc: -0.294, rules: -0.116, oos: { smc: -0.041, rules: -0.099 },
           note: 'SMC: 57 trades since 2021, 32% wins, CI -0.61 .. +0.03; rules reliably negative' },
  '1d':  { smc: -0.151, rules: -0.017, oos: { smc: -0.329, rules: -0.041 },
           note: 'SMC: only 8 trades since 2018, too few to judge; rules slightly negative, no edge' },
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
             .replace(/\.(NS|BO|MCX)$/, '') // RELIANCE.NS -> RELIANCE
             .replace(/\.(P|PERP)$/, '') // BTCUSD.P (Delta perpetual) -> BTCUSD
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
    const oos = tf.oos?.[engine];
    const judged = typeof oos === 'number' ? Math.min(net, oos) : net;
    const v = judged > 0 ? 'pass' : judged > -0.15 ? 'warn' : 'fail';
    const sgn = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`;
    items.push(item('timeframe', `Timeframe ${timeframe} with ${engine}`, v,
      `${sgn(net)} net across all instruments`
      + (typeof oos === 'number' ? `, ${sgn(oos)} out-of-sample since 9 Aug` : '')
      + ` — ${tf.note}`));
  } else {
    items.push(item('timeframe', `Timeframe ${timeframe}`, 'warn', 'never measured'));
  }

  // ---- 3. this exact cell ---------------------------------------------
  const cell = CELLS[timeframe]?.[engine]?.[base];
  if (cell) {
    const [net, win] = cell;
    const v = net > 0 ? 'pass' : net > -0.15 ? 'warn' : 'fail';
    items.push(item('cell', `${base} on ${timeframe} with ${engine}`, v,
      `measured ${net >= 0 ? '+' : ''}${net.toFixed(3)}R net at ${win.toFixed(1)}% win rate`
      + (TF_TOTALS[timeframe]?.oos
        ? ' over the whole window — one instrument, not split; the timeframe line above is the out-of-sample read'
        : '')));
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
