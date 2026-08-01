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
