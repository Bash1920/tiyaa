// Trend Setup — every trend read the engine computes, shown together.
//
// WHY THIS EXISTS
// The engine computes five directional trend reads and a regime read. The
// checklist uses exactly ONE of them (the SMA20/50 cross) and the rest were
// never displayed. On 3 Aug 2026 that produced a BUY labelled "uptrend" while
// price had fallen 4-6% on the week, four of the six reads said down or
// no-trend, and nothing on screen showed the disagreement.
//
// This does NOT change any signal. It shows what the engine already knows.
//
// WHAT THE MEASUREMENT SAYS (3047 signals, 1h, BTC/ETH/XAU/SOL)
// Per read, expectancy when it AGREES with the trade vs when it DISAGREES:
//
//   smc         agrees +0.091R [+0.012,+0.171]   disagrees -0.166R [-0.235,-0.098]
//   ema_slope   agrees +0.077R [+0.005,+0.149]   disagrees -0.060R [-0.113,-0.007]
//   sma_cross   agrees +0.048R [-0.017,+0.113]   disagrees -0.057R [-0.113,-0.000]
//   price_72    agrees -0.100R [-0.163,-0.036]   disagrees +0.064R [+0.007,+0.121]
//   htf_bias    agrees -0.134R [-0.200,-0.068]   disagrees +0.122R [+0.062,+0.183]
//
// Two of them are INVERTED on this sample: agreeing with the higher-timeframe
// bias, or with 72-bar price direction, measured WORSE than fighting it. That
// is the mean-reversion character of this engine showing up in the data.
//
// THE TALLY IS NOT A CONFIDENCE SCORE. Expectancy by number of reads agreeing:
//   0/5 -0.011R   1/5 +0.027R   2/5 -0.014R   3/5 -0.057R   4/5 -0.041R   5/5 +0.080R
// Pearson r between the tally and the outcome is -0.0009, and the ranking is
// non-monotonic and unstable across a walk-forward split (3/5 goes +0.083R
// in-sample to -0.222R out-of-sample). The count is descriptive only, and the
// UI has to say so — a "5 of 5 agree" badge that implies a better trade would
// be inventing confidence the data refuses to support.

// Per-read annotation, straight from the numbers above. `edge` is what the
// measurement supports, NOT advice.
const READ_META = {
  sma_cross: {
    label: 'MA cross (SMA20 vs SMA50)',
    note: 'The only read the checklist uses. Lags badly in a turn.',
    edge: 'mild: agreeing +0.048R, disagreeing -0.057R',
  },
  ema_slope: {
    label: 'EMA21 + slope',
    note: 'Faster than the SMA cross; computed but not part of the default gate.',
    edge: 'agreeing +0.077R [+0.005,+0.149]',
  },
  smc: {
    label: 'Market structure (SMC)',
    note: 'Higher highs / higher lows. Strongest single read on the sample.',
    edge: 'agreeing +0.091R, disagreeing -0.166R [-0.235,-0.098]',
  },
  htf_bias: {
    label: 'Higher-timeframe bias',
    note: 'INVERTED on the measured sample — agreeing with it did worse.',
    edge: 'agreeing -0.134R, disagreeing +0.122R [+0.062,+0.183]',
    inverted: true,
  },
  price_72: {
    label: 'Price, last 72 bars',
    note: 'INVERTED on the measured sample — this engine buys weakness.',
    edge: 'agreeing -0.100R, disagreeing +0.064R [+0.007,+0.121]',
    inverted: true,
  },
};

const ORDER = ['smc', 'ema_slope', 'sma_cross', 'htf_bias', 'price_72'];

function dir(up) {
  return up === null || up === undefined ? 'unknown' : (up ? 'up' : 'down');
}

/**
 * @param {object} sig    analyze-chart result
 * @param {array}  candles the candles it was computed from
 */
function buildTrendPanel(sig, candles) {
  const ind = sig.indicators || {};
  const side = sig.signal;
  const directional = side === 'BUY' || side === 'SELL';
  const reads = {};

  // 1. SMA cross
  const a = ind.sma_20;
  const b = ind.sma_50;
  reads.sma_cross = {
    direction: dir(a != null && b != null ? a > b : null),
    detail: a != null && b != null
      ? `SMA20 ${a} ${a > b ? '>' : '<'} SMA50 ${b}` : 'moving averages unavailable',
  };

  // 2. EMA21 + slope
  const e = sig.ema_line || {};
  reads.ema_slope = {
    direction: e.ok ? dir(e.side === 'BUY') : 'unknown',
    detail: e.ok
      ? `price ${e.side === 'BUY' ? 'above' : 'below'} EMA${e.ema_len}, line ${e.slope_dir}`
      : (e.reason || 'unavailable'),
  };

  // 3. SMC structure
  const st = sig.smc || {};
  reads.smc = {
    direction: st.bias === 'bullish' ? 'up' : st.bias === 'bearish' ? 'down' : 'unknown',
    detail: st.bias
      ? `${st.bias} structure${st.event ? ` (${st.event})` : ''}`
      : 'no clear structure',
  };

  // 4. Higher-timeframe bias
  const htf = sig.htf_bias;
  reads.htf_bias = {
    direction: htf === 'BUY' ? 'up' : htf === 'SELL' ? 'down' : 'unknown',
    detail: htf ? `4x timeframe reads ${htf}` : 'unavailable',
  };

  // 5. Raw price over 72 bars — what the eye actually sees on the chart, and
  // the read whose absence caused the "why is it buying a downtrend" confusion.
  const cl = (candles || []).map((c) => c.close).filter(Number.isFinite);
  let roc72 = null;
  let roc24 = null;
  if (cl.length > 72) {
    const px = cl[cl.length - 1];
    roc72 = 100 * (px - cl[cl.length - 73]) / cl[cl.length - 73];
    roc24 = 100 * (px - cl[cl.length - 25]) / cl[cl.length - 25];
  }
  reads.price_72 = {
    direction: roc72 == null ? 'unknown' : dir(roc72 > 0),
    detail: roc72 == null ? 'not enough history'
      : `${roc24 >= 0 ? '+' : ''}${roc24.toFixed(2)}% over 24 bars, ${roc72 >= 0 ? '+' : ''}${roc72.toFixed(2)}% over 72`,
  };

  // Score each read against the trade side.
  let agree = 0;
  let known = 0;
  const list = ORDER.map((key) => {
    const r = reads[key];
    const meta = READ_META[key];
    let agrees = null;
    if (directional && r.direction !== 'unknown') {
      agrees = (side === 'BUY' && r.direction === 'up') || (side === 'SELL' && r.direction === 'down');
      known += 1;
      if (agrees) agree += 1;
    }
    return { key, label: meta.label, direction: r.direction, detail: r.detail,
             agrees, note: meta.note, edge: meta.edge, inverted: !!meta.inverted };
  });

  const ms = sig.market_state || {};
  return {
    side,
    reads: list,
    regime: {
      state: ms.state || null,
      adx: ms.adx ?? null,
      detail: ms.reason || null,
      // Measured, and weak — stated so it is not read as a filter.
      edge: 'ranging +0.035R vs trending -0.036R — both CIs cross zero',
    },
    consensus: {
      agree,
      of: known,
      // The single most important field here. Everything about the tally is
      // descriptive; saying otherwise would manufacture confidence.
      predictive: false,
      note: 'Descriptive only. Measured across 3047 signals, the number of reads agreeing has NO relationship to the outcome (r = -0.0009) and the ranking flips across a walk-forward split. A high count does not mean a better trade.',
    },
    disagreement: directional && known > 0 && agree !== known && agree !== 0,
    note: 'These are the trend reads the engine already computes. Only the MA cross feeds the checklist; the rest are shown so the setup is visible before you act. None of this is advice.',
  };
}

module.exports = { buildTrendPanel, READ_META };
