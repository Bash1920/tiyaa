// Signal Integrity Monitor — automated self-checks that run on every signal.
//
// Purpose: catch bugs that would corrupt a LIVE signal, and surface them on the
// signal itself so they can never pass silently. This module only OBSERVES —
// it never alters a signal, so it cannot affect signal quality.
//
// Severity:
//   critical — do not act on this signal (wrong data / broken levels)
//   warning  — usable but degraded (stale feed, thin history)
//   info     — worth knowing (market closed, no volume data)

const timing = require('./signalTiming');

function issue(severity, code, message, detail) {
  return { severity, code, message, detail };
}

/**
 * @param {object} sig    result from the Python engine
 * @param {array}  candles the candles the signal was computed from
 * @param {string} source 'binance' | 'yahoo'
 */
// Symbols we serve through a stand-in instrument. The signal logic is sound on
// these, but the PRICES are the proxy's, so entry/target/stop will not line up
// with a spot chart. That mismatch is invisible in the numbers themselves —
// nothing looks wrong until you try to place the trade — so it has to be said
// out loud rather than left for the user to discover on a live order ticket.
const PROXY_INSTRUMENTS = {
  'SI=F': { real: 'spot silver (XAGUSD)', what: 'silver futures' },
  'CL=F': { real: 'spot WTI', what: 'WTI crude futures' },
  'BZ=F': { real: 'spot Brent', what: 'Brent crude futures' },
  'GC=F': { real: 'spot gold (XAUUSD)', what: 'gold futures' },
};

function checkSignal(sig, candles, source, resolvedSymbol) {
  const issues = [];

  // ---- 0. PROXY INSTRUMENT ----------------------------------------------
  const proxy = resolvedSymbol && PROXY_INSTRUMENTS[String(resolvedSymbol).toUpperCase()];
  if (proxy) {
    issues.push(issue('warning', 'proxy_instrument',
      `Prices are ${proxy.what}, not ${proxy.real} — entry/target/stop will not match a spot chart.`,
      `served via ${resolvedSymbol}`));
  }
  const now = Date.now();
  const tf = sig.timeframe;
  const tfMs = timing.tfMs(tf);

  // ---- 1. DATA FRESHNESS -------------------------------------------------
  // A signal computed on stale candles is a signal about the past.
  if (Array.isArray(candles) && candles.length) {
    const lastAge = now - candles[candles.length - 1].time;
    const bars = lastAge / tfMs;
    const hrs = lastAge / 3600000;
    // Only crypto trades around the clock. On a session market (Yahoo), data
    // that stopped over an hour ago is almost always a market close, not a
    // broken feed — and saying "lagging" for a market that shut hours ago
    // understates it: the signal is from the previous session, not merely late.
    const likelyClosed = source === 'yahoo' && hrs > 1.5;
    const age = `last candle ${hrs >= 2 ? hrs.toFixed(1) + ' h' : Math.round(lastAge / 60000) + ' min'} old (${bars.toFixed(1)} bars)`;
    if (bars > 12) {
      issues.push(issue('critical', 'data_stale',
        likelyClosed
          ? 'Market appears CLOSED — this signal is from the last session, not live. Do not trade it until the market reopens.'
          : 'Market data is far behind — the feed may be broken. This signal does not reflect current price.',
        age));
    } else if (bars > 3) {
      issues.push(issue('warning', likelyClosed ? 'data_stale_session' : 'data_lagging',
        likelyClosed
          ? 'Market looks CLOSED or between sessions — this signal is from the last session, not live prices.'
          : 'Data is lagging; the signal may not reflect the current price.',
        age));
    }

    // ---- 2. DATA GAPS ----------------------------------------------------
    // Missing candles distort every indicator computed from them. But only
    // INTRA-SESSION gaps are defects: a market that trades 09:15-15:30 IST
    // leaves an 18h hole every night and 66h every weekend, and futures/forex
    // break daily. Counting those as "missing data" makes the monitor cry wolf
    // on every session-based instrument, so it gets ignored when it matters.
    // Crypto (Binance) genuinely runs 24/7, so there every gap is real.
    const sessionBased = source !== 'binance';
    // Two things mark a hole as market structure rather than a dropout:
    //   1. it is long  — 4+ bars is an overnight/weekend close, not a lost bar;
    //   2. it RECURS   — gold futures pause 1h every day, so a 2h hole appears
    //      once per session. A real feed dropout is sporadic, not a daily habit.
    // Anything short AND non-recurring is treated as genuinely missing data.
    const sessionBreak = tfMs * 4;
    const holes = [];
    for (let i = 1; i < candles.length; i++) {
      const d = candles[i].time - candles[i - 1].time;
      if (d > tfMs * 1.5) holes.push(Math.round(d / tfMs));
    }
    const freq = new Map();
    for (const bars of holes) freq.set(bars, (freq.get(bars) || 0) + 1);
    const RECURRING = 3;   // same-size hole this many times = scheduled pause
    let gaps = 0;
    let breaks = 0;
    for (const bars of holes) {
      const structural = sessionBased
        && (bars * tfMs >= sessionBreak || freq.get(bars) >= RECURRING);
      if (structural) breaks++;
      else gaps++;
    }
    const gapPct = gaps / candles.length;
    if (gapPct > 0.10) {
      issues.push(issue('critical', 'data_gaps',
        'Too many missing candles — indicators are unreliable.',
        `${gaps} gaps in ${candles.length} candles`));
    } else if (gaps > 0 && gapPct > 0.02) {
      issues.push(issue('warning', 'data_gaps_minor',
        'Some candles are missing from the feed.', `${gaps} gaps`));
    }
    if (breaks > 0) {
      issues.push(issue('info', 'session_breaks',
        'History spans market closes — normal for this instrument.',
        `${breaks} session break(s)`));
    }

    // ---- 3. PRICE SANITY -------------------------------------------------
    // Catches feed corruption / wrong-instrument bugs (e.g. a $28 "Bitcoin").
    const closes = candles.slice(-50).map((c) => c.close).filter(Number.isFinite);
    if (closes.length > 5) {
      const sorted = [...closes].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      const entry = sig.entry_price;
      if (Number.isFinite(entry) && median > 0) {
        const dev = Math.abs(entry - median) / median;
        if (dev > 0.5) {
          issues.push(issue('critical', 'price_outlier',
            'Entry price is wildly out of line with recent prices — possible wrong instrument or corrupt feed.',
            `entry ${entry} vs recent median ${median.toFixed(4)} (${(dev * 100).toFixed(0)}% off)`));
        }
      }
      // A single impossible bar-to-bar jump also indicates bad data.
      for (let i = 1; i < closes.length; i++) {
        if (closes[i - 1] > 0 && Math.abs(closes[i] - closes[i - 1]) / closes[i - 1] > 0.35) {
          issues.push(issue('warning', 'price_jump',
            'A very large single-bar price jump was found in the data.',
            `${closes[i - 1]} -> ${closes[i]}`));
          break;
        }
      }
    }

    // ---- 4. SUFFICIENT HISTORY ------------------------------------------
    if (candles.length < 60) {
      issues.push(issue('warning', 'thin_history',
        'Few candles available; longer-period indicators (SMA50) may be unstable.',
        `${candles.length} candles`));
    }
  } else {
    issues.push(issue('critical', 'no_candles', 'No candle data was available for this signal.'));
  }

  // ---- 5. INDICATOR VALIDITY --------------------------------------------
  const ind = sig.indicators || {};
  if (ind.rsi != null && (ind.rsi < 0 || ind.rsi > 100)) {
    issues.push(issue('critical', 'rsi_range', 'RSI is outside 0-100 — indicator math fault.', `RSI ${ind.rsi}`));
  }
  const nulls = ['rsi', 'macd', 'sma_20', 'sma_50', 'atr'].filter((k) => ind[k] == null);
  if (nulls.length >= 3) {
    issues.push(issue('warning', 'indicators_missing',
      'Several indicators could not be computed.', `missing: ${nulls.join(', ')}`));
  }

  // ---- 6. LEVEL GEOMETRY (the class of bug that hit forex R:R) ----------
  if (sig.signal === 'BUY' || sig.signal === 'SELL') {
    const { entry_price: e, target_price: t, stop_loss: s } = sig;
    if (![e, t, s].every(Number.isFinite)) {
      issues.push(issue('critical', 'levels_missing', 'Entry/target/stop are incomplete for a directional signal.'));
    } else {
      const geomOk = sig.signal === 'BUY' ? (t > e && e > s) : (t < e && e < s);
      if (!geomOk) {
        issues.push(issue('critical', 'levels_geometry',
          'Target/stop are on the wrong side of entry.', `${sig.signal}: entry ${e}, target ${t}, stop ${s}`));
      }
      const risk = Math.abs(e - s);
      if (risk > 0) {
        const rr = Math.abs(t - e) / risk;
        const declared = sig.risk_reward_ratio ?? 2;
        if (Math.abs(rr - declared) > 0.05) {
          issues.push(issue('critical', 'rr_mismatch',
            'Actual reward:risk does not match the value shown — rounding or level fault.',
            `actual ${rr.toFixed(3)} vs declared ${declared}`));
        }
      } else {
        issues.push(issue('critical', 'zero_risk', 'Stop equals entry — risk is zero, position size undefined.'));
      }
    }

    // ---- 7. TIMING WINDOW ------------------------------------------------
    if (!sig.valid_until) {
      issues.push(issue('warning', 'timing_missing', 'No validity window was attached to this signal.'));
    } else if (sig.valid_until < now) {
      issues.push(issue('warning', 'already_expired', 'This signal is already past its validity window.'));
    }
  }

  // ---- 8. CONFIRMATION PRESENT ------------------------------------------
  if (!sig.confirmation || !Array.isArray(sig.confirmation.checks)) {
    issues.push(issue('warning', 'confirmation_missing', 'Confirmation checklist did not run for this signal.'));
  }

  // ---- 9. SOURCE / MARKET CONTEXT ---------------------------------------
  if (source === 'yahoo') {
    issues.push(issue('info', 'delayed_source',
      'This feed can be delayed ~15 min — fine for analysis, not for fast entries.'));
  }

  // ---- 10. REPAINTING BAR ------------------------------------------------
  // The bug fixed on 2 Aug 2026. Binance and Yahoo both hand back the candle
  // that is still forming, and the engine used to analyse it — so SMA/RSI/MACD/
  // ATR and every pattern shifted as the bar filled, and the same setup could
  // read one verdict early in the bar and another later on no new information.
  // marketData now drops it at the source; this asserts it stayed dropped.
  if (Array.isArray(candles) && candles.length && Number.isFinite(tfMs)) {
    const last = candles[candles.length - 1];
    if (last.time + tfMs > now) {
      const pct = Math.round(100 * (now - last.time) / tfMs);
      issues.push(issue('critical', 'forming_bar',
        'The last candle has NOT closed yet — indicators are computed from a partial bar and will change before it does. This signal repaints.',
        `bar ${pct}% complete`));
    }
  }

  // ---- 11. COUNTER-TREND TAKE (regression guard) ------------------------
  // "the btc in down trend, why the hell its still showing buying?" — a green
  // TAKE while price fought the trend. Trend alignment is mandatory for TAKE,
  // so this is unreachable by construction; it is here to make sure it STAYS
  // unreachable if the verdict logic is ever edited again.
  const conf = sig.confirmation;
  if (conf && Array.isArray(conf.checks)) {
    const trend = conf.checks.find((c) => c.label === 'Trend alignment');
    if (conf.verdict === 'take' && trend && !trend.pass) {
      issues.push(issue('critical', 'counter_trend_take',
        'TAKE was shown on a signal that FAILS trend alignment — the gate is broken.',
        `${sig.signal} with ${trend.detail}`));
    }

    // ---- 12. CHECKLIST ARITHMETIC ---------------------------------------
    // The score in the badge must equal the ticks in the list. A mismatch means
    // the summary and the detail disagree, and the badge is what gets acted on.
    const actual = conf.checks.filter((c) => c.pass).length;
    if (Number.isFinite(conf.score) && conf.score !== actual) {
      issues.push(issue('critical', 'score_mismatch',
        'The confluence score does not match the checklist below it.',
        `badge says ${conf.score}, checklist has ${actual} passing`));
    }
  }

  // ---- 13. TREND CHECK ON A COIN FLIP -----------------------------------
  // Trend alignment is a hard pass/fail on SMA20 vs SMA50 with no deadband, so
  // when the two are nearly equal its answer is noise. Seen live on ETH 1h with
  // the averages 0.01 apart deciding the verdict.
  //
  // Severity is INFO, not warning, and that is a measured decision rather than a
  // cosmetic one. A converged pair of moving averages is a fact about the market
  // — the instrument is ranging — not a malfunction in this app, and every
  // attempt to "fix" it made the gate worse (2528 signals, 1h, walk-forward
  // 60/40):
  //     make the check FAIL inside 0.10xATR   dropped signals ran +0.000R
  //     make the check FAIL inside 0.25xATR   dropped signals ran +0.096R
  //   both DELETE PROFITABLE SIGNALS — the losers are not concentrated here.
  //     fall back to price-vs-SMA50, 0.25xATR  added +0.938R in-sample,
  //                                            then -0.030R out-of-sample
  //     fall back to price-vs-SMA50, 0.50xATR  +0.542R IS -> -0.140R OS
  //   the benefit is entirely in-sample; it does not survive the split.
  //
  // So the honest report is "this check is close to a coin flip on this bar,
  // weigh it yourself", NOT "the app is degraded" and NOT a silent override of
  // a verdict that measurement says is already the best available.
  if (ind.sma_20 != null && ind.sma_50 != null && Number.isFinite(ind.atr) && ind.atr > 0) {
    const sep = Math.abs(ind.sma_20 - ind.sma_50);
    if (sep < 0.10 * ind.atr) {
      issues.push(issue('info', 'trend_coin_flip',
        'SMA20 and SMA50 have converged — this instrument is ranging, so the trend check is close to a coin flip on this bar. Weigh it accordingly.',
        `separation ${sep.toFixed(4)} vs ATR ${Number(ind.atr).toFixed(4)}`));
    }
  }

  // ---- 16. TREND CHECK LAGS ACTUAL PRICE DIRECTION ----------------------
  // The SMA20/SMA50 cross is slow. Observed 3 Aug 2026: BTC had fallen 4.27%
  // over a week and ETH 6.05%, and the cross read UPTREND on both — by 0.107%
  // and 0.09%. Trend alignment is mandatory for TAKE, so the app showed BUY
  // setups in a visibly falling market and said "uptrend" with a straight face.
  //
  // INFO, and the gate is NOT changed, because requiring price direction to
  // agree was measured and it deletes profitable signals (2529 signals, 1h,
  // walk-forward, paired on the disagreements):
  //     also require 6h  price direction   dropped signals ran +0.119R
  //     also require 24h price direction   dropped signals ran +0.099R
  //     also require 72h price direction   dropped signals ran +0.208R
  //   and split by 72h direction, the DISAGREEING TAKEs returned +0.208R
  //   [+0.049, +0.367] against +0.024R for the agreeing ones.
  //
  // The engine is buying weakness near support — mean reversion — and that is
  // where its edge measures strongest. The signal is not wrong. What was wrong
  // was the app calling it an uptrend while price fell and showing no trace of
  // the fall, so this states the actual move next to the label.
  if (Array.isArray(candles) && candles.length > 72 && Number.isFinite(tfMs)) {
    const cl = candles.map((c) => c.close).filter(Number.isFinite);
    const px = cl[cl.length - 1];
    const back = (n) => (cl.length > n ? 100 * (px - cl[cl.length - 1 - n]) / cl[cl.length - 1 - n] : null);
    const r24 = back(24);
    const r72 = back(72);
    const up = ind.sma_20 != null && ind.sma_50 != null ? ind.sma_20 > ind.sma_50 : null;
    // A FLAT market is not a contradiction. Treating "not positive" as "went the
    // other way" fires this on every unchanged series, which is how a note stops
    // meaning anything. Require a real move on both lookbacks.
    const MOVED = 0.25; // percent
    const moved = r24 != null && r72 != null
      && Math.abs(r24) >= MOVED && Math.abs(r72) >= MOVED;
    if (up !== null && moved && (up !== (r24 > 0)) && (up !== (r72 > 0))) {
      const bars = (n) => `${n} bars ${back(n) >= 0 ? '+' : ''}${back(n).toFixed(2)}%`;
      issues.push(issue('info', 'trend_lags_price',
        `The moving-average cross reads ${up ? 'UPTREND' : 'DOWNTREND'}, but price has actually gone the other way. The cross lags; this is a mean-reversion setup, not a momentum one.`,
        `${bars(24)}, ${bars(72)} — cross says ${up ? 'up' : 'down'}`));
    }
  }

  // ---- 15. CONTRADICTORY CANDLESTICK PATTERNS ---------------------------
  // The checklist item only tests that SOME pattern printed, not that it backs
  // the trade — and 22% of directional signals carry a bullish and a bearish
  // pattern simultaneously. XAUUSD produced Shooting Star (bearish) alongside
  // Hammer and Bullish Engulfing on a BUY.
  //
  // INFO, not a defect, and not a veto. Requiring agreement was measured and it
  // deletes profitable signals (+0.096R on the dropped set over 3116 signals),
  // so the gate is left alone. But a tick beside five mutually contradictory
  // patterns reads as confirmation when it is the opposite, so it gets said.
  const BULL_PATTERNS = new Set(['Bullish Engulfing', 'Hammer', 'Morning Star']);
  const BEAR_PATTERNS = new Set(['Bearish Engulfing', 'Shooting Star', 'Evening Star']);
  const pats = sig.patterns_detected || [];
  if (pats.length) {
    const bull = pats.filter((p) => BULL_PATTERNS.has(p));
    const bear = pats.filter((p) => BEAR_PATTERNS.has(p));
    if (bull.length && bear.length) {
      issues.push(issue('info', 'contradictory_patterns',
        'The candlestick patterns on this bar point BOTH ways, so the pattern tick is not evidence for the direction.',
        `bullish: ${bull.join(', ')} | bearish: ${bear.join(', ')}`));
    } else if ((sig.signal === 'BUY' && bear.length && !bull.length)
            || (sig.signal === 'SELL' && bull.length && !bear.length)) {
      issues.push(issue('info', 'pattern_opposes_signal',
        `Every directional pattern on this bar points AGAINST the ${sig.signal}.`,
        (sig.signal === 'BUY' ? bear : bull).join(', ')));
    }
  }

  // ---- 14. EXIT PROFILE CONSISTENCY -------------------------------------
  // TIYAA_EXITS silently reverts to v2 when it is not passed on start, which has
  // bitten once. Verify the levels actually match the profile being advertised.
  // DIRECTIONAL ONLY. A HOLD still carries entry/target/stop for reference, but
  // they are not a trade and do not follow the ATR multiples — checking them
  // flags every HOLD as defective, which is a false positive in the one place
  // the monitor most needs to be trusted.
  const EXPECTED = { legacy: { stop: 1.0, target: 2.0 }, v2: { stop: 2.5, target: 1.5 } };
  const prof = (sig.signal === 'BUY' || sig.signal === 'SELL') ? EXPECTED[sig.exit_profile] : null;
  if (prof && Number.isFinite(ind.atr) && ind.atr > 0
      && Number.isFinite(sig.entry_price) && Number.isFinite(sig.stop_loss)) {
    const stopMult = Math.abs(sig.entry_price - sig.stop_loss) / ind.atr;
    if (Math.abs(stopMult - prof.stop) > 0.15) {
      issues.push(issue('warning', 'exit_profile_mismatch',
        `Levels do not match the "${sig.exit_profile}" exit profile being shown.`,
        `stop is ${stopMult.toFixed(2)}x ATR, expected ${prof.stop}x`));
    }
  }

  const critical = issues.filter((i) => i.severity === 'critical').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;
  return {
    ok: critical === 0,
    status: critical > 0 ? 'critical' : warnings > 0 ? 'warning' : 'ok',
    critical,
    warnings,
    issues,
    checked_at: new Date().toISOString(),
  };
}

module.exports = { checkSignal };
