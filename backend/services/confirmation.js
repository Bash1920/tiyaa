// Trade Confirmation Checklist — decision SUPPORT, not advice.
// Aggregates the objective conditions we already compute into a transparent
// checklist + confluence score, so the user can decide for themselves.
// It never says "take this trade"; it reports how many conditions align.

function check(label, pass, detail) {
  return { label, pass: !!pass, detail };
}

// rule = analyze-chart result (has signal, confidence, indicators, patterns,
// freshness, smc).
function buildConfirmation(rule) {
  const ind = (rule && rule.indicators) || {};
  const side = rule && rule.signal;
  const directional = side === 'BUY' || side === 'SELL';
  const checks = [];

  checks.push(check('Directional signal', directional,
    directional ? `${side} signal generated` : 'HOLD — engine sees no edge'));

  if (directional) {
    const conf = rule.confidence || 0;
    checks.push(check('Confidence ≥ 60%', conf >= 60, `confidence ${conf}%`));

    // Trend alignment via the EMA signal line: price on the right side of EMA21
    // AND the line sloping that way. This replaced the SMA20/50 cross because
    // the cross does not survive out-of-sample. Measured on 1h, BTC/ETH/XAU/SOL:
    //     SMA20/50     n=1210  35.8% win  +0.055R  [-0.014, +0.125]
    //     EMA21+slope  n=1174  38.3% win  +0.108R  [+0.037, +0.179]
    // and on a 60/40 split the SMA check flips negative out-of-sample
    // (+0.116R -> -0.025R) while the EMA one strengthens (+0.080R -> +0.149R).
    // Inside the full checklist the swap also more than doubles the qualifying
    // signals (80 -> 179) at comparable expectancy.
    //
    // ADX gating and higher-timeframe agreement are supported by ema_signal.py
    // but left OFF: the ADX gate cost ~0.026R and HTF agreement took the filter
    // from +0.082R to -0.015R.
    const ema = rule.ema_line || {};
    if (ema.ok) {
      checks.push(check('Trend alignment', rule.ema_agrees === true,
        `price ${ema.side === 'BUY' ? 'above' : 'below'} EMA${ema.ema_len}, line ${ema.slope_dir}`));
    } else {
      // Fail closed. Too few closed bars to build the EMA is not evidence for
      // the trade, and passing on missing data is how a filter stops filtering.
      checks.push(check('Trend alignment', false, ema.reason || 'EMA unavailable'));
    }

    // RSI not fighting the trade
    if (ind.rsi != null) {
      const pass = side === 'BUY' ? ind.rsi < 60 : ind.rsi > 40;
      checks.push(check('RSI not contrarian', pass, `RSI ${ind.rsi}`));
    } else {
      checks.push(check('RSI not contrarian', false, 'RSI unavailable'));
    }

    // MACD confirms
    if (ind.macd != null && ind.macd_signal != null) {
      const bull = ind.macd > ind.macd_signal;
      const pass = (side === 'BUY' && bull) || (side === 'SELL' && !bull);
      checks.push(check('MACD confirms', pass, bull ? 'MACD above signal' : 'MACD below signal'));
    } else {
      checks.push(check('MACD confirms', false, 'MACD unavailable'));
    }

    // Confirming candlestick pattern
    const pats = rule.patterns_detected || [];
    checks.push(check('Confirming pattern', pats.length > 0, pats.length ? pats.join(', ') : 'none detected'));

    // Market structure (SMC): higher highs + higher lows = bullish, and the
    // mirror for bearish. This is a VETO, not evidence — it is here because
    // signals taken against structure measured -0.151R [-0.202, -0.099] over
    // 1786 samples, an interval that excludes zero, while signals with it were
    // about break-even. The exclusion is what is well-evidenced; nobody should
    // read a passing structure check as a reason the trade will win.
    //
    // A neutral structure (no clear sequence of highs and lows) FAILS rather
    // than passes. It is not evidence in favour, and treating "unknown" as
    // agreement is how a veto quietly becomes a rubber stamp.
    const smc = rule.smc || {};
    if (smc.bias === 'bullish' || smc.bias === 'bearish') {
      const agrees = (side === 'BUY' && smc.bias === 'bullish')
        || (side === 'SELL' && smc.bias === 'bearish');
      checks.push(check('Structure agrees', agrees, `${smc.bias} structure`));
    } else {
      checks.push(check('Structure agrees', false, 'no clear structure'));
    }

    // Timing is fresh (the "right time" from the timing feature)
    const fresh = rule.freshness;
    checks.push(check('Timing is fresh', fresh === 'fresh' || fresh === 'aging', fresh || 'n/a'));

  }

  const max = checks.length;
  const score = checks.filter((c) => c.pass).length;
  const fraction = max ? score / max : 0;

  let level;
  if (!directional) level = 'no-setup';
  else if (fraction >= 0.8) level = 'high';
  else if (fraction >= 0.6) level = 'moderate';
  else if (fraction >= 0.4) level = 'low';
  else level = 'weak';

  // TAKE / CONSIDER / SKIP verdict — a selectivity gate. NOT financial advice:
  // "TAKE" means every technical condition aligns, not that the trade will win.
  //
  // TAKE requires ALL checks. It used to allow one failure (>= 6/7), and that
  // one failure was Trend alignment 40% of the time — i.e. a green badge on a
  // BUY while price sat under both moving averages. Measured over 3117 signals
  // on 1h across BTC/ETH/XAU/SOL:
  //     all directional            3117   -0.033R
  //     TAKE at >= 6/7             1208   +0.014R  [-0.054, +0.082]
  //       of those, counter-trend   486   -0.074R
  //     TAKE requiring every check  104   +0.356R  [+0.099, +0.613]
  // Only the strict population clears zero. Allowing one failure diluted the
  // gate until it was indistinguishable from taking everything.
  //
  // The cost is deliberate: roughly a twelfth as many green lights. The rarity
  // IS the edge — every relaxation of it is where the edge leaked out.
  let verdict;
  if (!directional) verdict = 'no-setup';
  else if (score === max) verdict = 'take';
  else if (fraction >= 4 / 7) verdict = 'consider';
  else verdict = 'skip';

  return {
    score,
    max,
    percent: Math.round(fraction * 100),
    level, // high | moderate | low | weak | no-setup
    verdict, // take | consider | skip | no-setup
    checks,
    note: 'A checklist of technical conditions — not financial advice. Whether to trade is your decision.',
  };
}

module.exports = { buildConfirmation };
