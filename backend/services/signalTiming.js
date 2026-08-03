// Signal lifecycle: validity window + outcome tracking.
// A BUY/SELL signal is valid until target OR stop OR expiry (N bars). As new
// candles arrive we resolve it to Won / Lost / Expired.
const config = require('./config');

// THE canonical bar-length table. marketData imports it rather than keeping its
// own — two copies had already drifted apart ('1w' here, '1wk' there; 4h present
// in one and missing from the other), and a timeframe the data layer accepts but
// the route rejects is indistinguishable from a broken feed.
const TF_MS = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000,
  '12h': 43_200_000, '1d': 86_400_000, '1w': 604_800_000, '1wk': 604_800_000,
};

const DEFAULT_BARS_VALID = 8; // how many bars a signal stays actionable

const SUPPORTED_TIMEFRAMES = Object.keys(TF_MS);

function isValidTimeframe(tf) {
  return Object.prototype.hasOwnProperty.call(TF_MS, tf);
}

function tfMs(timeframe) {
  return TF_MS[timeframe] || TF_MS['15m'];
}

function barsValid() {
  const n = Number(config.get().signalBarsValid);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BARS_VALID;
}

// Is this signal trackable? (directional with all levels present)
function isTrackable(s) {
  return (s.signal === 'BUY' || s.signal === 'SELL' || s.signal_type === 'BUY' || s.signal_type === 'SELL')
    && s.entry_price != null && s.target_price != null && s.stop_loss != null;
}

// Compute the validity window at signal-creation time.
function computeValidity(timeframe, epoch = Date.now()) {
  const bars = barsValid();
  return { signal_epoch: epoch, bars_valid: bars, valid_until: epoch + bars * tfMs(timeframe) };
}

// Resolve outcome against candles that occurred AFTER the signal.
// Returns { outcome, resolved_at, resolved_bars } — outcome one of
// pending | won | lost | expired.
function evaluateOutcome(signal, candles, now = Date.now()) {
  const side = signal.signal_type || signal.signal;
  const { entry_price, target_price, stop_loss, signal_epoch, valid_until } = signal;
  if (!isTrackable(signal)) return { outcome: 'untracked', resolved_at: null, resolved_bars: null };

  const windowEnd = Math.min(valid_until, now);
  const after = (candles || [])
    .filter((c) => c.time > signal_epoch && c.time <= windowEnd)
    .sort((a, b) => a.time - b.time);

  // A moving stop: once price travels far enough in favour (arm_price), the stop
  // is pulled to entry. Absent arm_price this loop behaves exactly as before.
  //
  // Two deliberate choices, both conservative:
  //  - Arming is evaluated at the END of a bar, so a breakeven stop only applies
  //    from the NEXT bar. Intrabar order is unknowable from OHLC: a bar whose
  //    high reached the arm level and whose low reached entry could have gone
  //    either way, and assuming the favourable order would invent free wins.
  //  - The target is checked before arming, so a bar that reaches both the arm
  //    level and the target counts as won, not as an armed scratch.
  //
  // Hitting a moved stop is 'scratch' (0R), not 'lost' (-1R) — the whole point of
  // the profile is that those exits cost nothing. Collapsing them into 'lost'
  // would make the challenger look worse than it is.
  const armPrice = signal.arm_price ?? null;
  let stop = stop_loss;
  let armed = false;
  for (let i = 0; i < after.length; i++) {
    const c = after[i];
    if (side === 'BUY') {
      // Conservative: if a bar spans both, count the stop (pessimistic).
      if (c.low <= stop) return done(armed ? 'scratch' : 'lost', c.time, i + 1);
      if (c.high >= target_price) return done('won', c.time, i + 1);
    } else { // SELL
      if (c.high >= stop) return done(armed ? 'scratch' : 'lost', c.time, i + 1);
      if (c.low <= target_price) return done('won', c.time, i + 1);
    }
    if (armPrice != null && !armed) {
      const reached = side === 'BUY' ? c.high >= armPrice : c.low <= armPrice;
      if (reached) { armed = true; stop = entry_price; }
    }
  }
  // "No candle hit the target or stop" and "we have no candles for that window"
  // look identical from here, and only the first means expired. If our history
  // starts AFTER the signal fired, the window is simply unobserved — calling it
  // expired would invent a 0R result and quietly bias the record toward
  // break-even. Leave it pending; unknown is not the same as flat.
  // Observed means the candles span the WHOLE window: they start at or before
  // the signal and reach its end. Checking only the start misses a stale feed,
  // where we hold history but not the bars that would have decided the trade.
  const list = candles || [];
  const observed = list.length > 0
    && list[0].time <= signal_epoch
    && list[list.length - 1].time >= windowEnd - tfMs(signal.timeframe);
  if (now > valid_until && observed) {
    return { outcome: 'expired', resolved_at: valid_until, resolved_bars: null };
  }
  return { outcome: 'pending', resolved_at: null, resolved_bars: null };
}

function done(outcome, resolved_at, resolved_bars) {
  return { outcome, resolved_at, resolved_bars };
}

// Add display fields (freshness, time left, age) for the UI.
function enrich(signal, now = Date.now()) {
  const ms = tfMs(signal.timeframe);
  const out = { ...signal };
  if (!isTrackable(signal) || !signal.signal_epoch) {
    out.freshness = 'untracked';
    out.outcome = 'untracked';
    return out;
  }
  const ageBars = (now - signal.signal_epoch) / ms;
  const barsLeft = Math.max(0, (signal.valid_until - now) / ms);
  out.age_bars = Math.floor(ageBars);
  out.bars_left = Math.ceil(barsLeft);
  out.valid_until_iso = new Date(signal.valid_until).toISOString();
  out.ms_left = Math.max(0, signal.valid_until - now);

  if (['won', 'lost', 'expired'].includes(signal.outcome)) out.freshness = 'resolved';
  else if (now > signal.valid_until) out.freshness = 'expired';
  else if (ageBars < 1) out.freshness = 'fresh';
  else if (ageBars < 3) out.freshness = 'aging';
  else out.freshness = 'late';
  return out;
}

module.exports = {
  TF_MS, SUPPORTED_TIMEFRAMES, isValidTimeframe, tfMs, barsValid,
  isTrackable, computeValidity, evaluateOutcome, enrich,
};
