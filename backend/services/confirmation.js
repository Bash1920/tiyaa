// Trade Confirmation Checklist — decision SUPPORT, not advice.
// Aggregates the objective conditions we already compute into a transparent
// checklist + confluence score, so the user can decide for themselves.
// It never says "take this trade"; it reports how many conditions align.

// ---------------------------------------------------------------------------
// Verdict mode.
//
// 'original' (DEFAULT) is the gate this app shipped with: 7 checks, trend read
// from the SMA20/50 cross, TAKE at 6 of 7 — one check may fail.
//
// 'strict' is the tightened version: 8 checks, trend read from the EMA signal
// line, market structure added as a veto, and TAKE requires ALL of them.
//
// Strict measured better (+0.303R vs +0.014R on the same signals) but that came
// from 89 backtested samples which swing from -0.039R to +0.763R across halves,
// and it cut TAKE to 2.9% of signals — in practice the green light stopped
// appearing. A gate nobody can act on is not an improvement, and the evidence
// behind it was never strong enough to justify making the app unusable.
//
// Default is 'original' ON PURPOSE. TIYAA_EXITS already has to be passed on
// every start or it silently reverts, and that footgun has bitten once; a second
// switch that quietly changes behaviour when forgotten would be worse than the
// problem it solves. Opt IN to strict:  TIYAA_VERDICT=strict
// ---------------------------------------------------------------------------
const VERDICT_MODE = (process.env.TIYAA_VERDICT || 'original').trim().toLowerCase() === 'strict'
  ? 'strict' : 'original';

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
    if (VERDICT_MODE === 'strict') {
      const ema = rule.ema_line || {};
      if (ema.ok) {
        checks.push(check('Trend alignment', rule.ema_agrees === true,
          `price ${ema.side === 'BUY' ? 'above' : 'below'} EMA${ema.ema_len}, line ${ema.slope_dir}`));
      } else {
        // Fail closed. Too few closed bars to build the EMA is not evidence for
        // the trade, and passing on missing data is how a filter stops filtering.
        checks.push(check('Trend alignment', false, ema.reason || 'EMA unavailable'));
      }
    } else if (ind.sma_20 != null && ind.sma_50 != null) {
      const up = ind.sma_20 > ind.sma_50;
      const pass = (side === 'BUY' && up) || (side === 'SELL' && !up);
      checks.push(check('Trend alignment', pass,
        up ? 'uptrend (SMA20>SMA50)' : 'downtrend (SMA20<SMA50)'));
    } else {
      checks.push(check('Trend alignment', false, 'moving averages unavailable'));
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

    // Candlestick pattern PRESENT — deliberately not "confirming".
    //
    // This tests only that the bar printed a recognised pattern; it does NOT
    // check the pattern agrees with the trade. A BUY passes on a Shooting Star.
    // Seen live on XAUUSD carrying ['Doji','Doji','Shooting Star','Hammer',
    // 'Bullish Engulfing'] — mutually contradictory — and ticking this check on
    // a BUY. 22% of all directional signals carry both a bullish and a bearish
    // pattern at once.
    //
    // Requiring agreement was measured and REJECTED (3116 signals, 1h,
    // walk-forward 60/40, paired on the disagreements):
    //     require an agreeing pattern   dropped signals ran +0.096R
    //     require agreeing > opposing   dropped signals ran +0.007R
    // Both DELETE PROFITABLE SIGNALS, and the dropped set swings from -0.116R
    // in-sample to +0.400R out-of-sample — no stable effect to exploit.
    //
    // So the gate is unchanged and the LABEL is corrected instead. Calling this
    // "Confirming pattern" told you the pattern backed the trade, which is the
    // one thing it never established.
    const pats = rule.patterns_detected || [];
    checks.push(check('Pattern present', pats.length > 0,
      pats.length ? pats.join(', ') : 'none detected'));

    // Structure is a strict-mode veto only; the original gate had no such check.
    if (VERDICT_MODE === 'strict') {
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
  // "TAKE" means the technical conditions align, not that the trade will win.
  //
  //   original : TAKE at 6/7 — one check may fail. Measured +0.014R
  //              [-0.054, +0.082] over 1208 signals, i.e. indistinguishable
  //              from taking everything.
  //   strict   : TAKE requires every check. Measured +0.303R [+0.031, +0.575]
  //              — but on 89 samples that swing from -0.039R to +0.763R across
  //              halves, and it fires on 2.9% of signals.
  //
  // Original is the default. Strict is better on the numbers and worse in the
  // hand: it withheld the green light so completely that the app stopped being
  // usable, on evidence too thin to justify that. Whether the strict gate is
  // real gets settled by the live record, not by choosing the flattering
  // backtest — /api/v1/track-record is what will answer it.
  // Trend alignment is MANDATORY for TAKE in both modes.
  //
  // At a bare 6/7 the check that failed was the trend one ~38% of the time,
  // which produced exactly the complaint that prompted this: a green BUY while
  // price sat under both moving averages. Measured on 1h, BTC/ETH/XAU/SOL:
  //     TAKE 6/7 as-is             n=961  36% win  +0.048R  [-0.029, +0.124]
  //       of those, counter-trend  n=369  30% win  -0.062R
  //     TAKE 6/7 + trend required  n=592  39% win  +0.117R  [+0.015, +0.218]
  //     TAKE 7/7 (everything)      n= 76  39% win  +0.118R  [-0.168, +0.405]
  // Held out-of-sample: +0.107R -> +0.236R. It also beats the 7/7 gate, which
  // buys the same expectancy for an eighth of the signals.
  //
  // So one check may still fail — just not the one that decides whether you are
  // trading with the market or against it.
  const trendCheck = checks.find((c) => c.label === 'Trend alignment');
  const trendOk = trendCheck ? trendCheck.pass : false;

  let verdict;
  if (!directional) verdict = 'no-setup';
  else if (VERDICT_MODE === 'strict') verdict = score === max ? 'take' : (fraction >= 4 / 7 ? 'consider' : 'skip');
  else if (fraction >= 6 / 7 && trendOk) verdict = 'take';
  else if (fraction >= 4 / 7) verdict = 'consider';
  else verdict = 'skip';

  return {
    mode: VERDICT_MODE,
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
