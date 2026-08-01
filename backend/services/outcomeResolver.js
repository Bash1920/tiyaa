// Background outcome resolver.
//
// Outcomes used to be scored only when someone opened a symbol's history. A
// signal for an instrument you didn't happen to look at stayed 'pending' until
// its candles aged out of the fetch window, at which point it could never be
// judged. That left 912 signals permanently unknowable and every measurement
// computed on a biased ~42% of the record.
//
// This sweeps on a timer instead: any signal whose validity window has closed
// gets scored while its candles are still reachable.
//
// Three things it is careful about:
//   - It groups by (symbol, timeframe) so one fetch scores every signal waiting
//     on that series, instead of one request per row.
//   - It paces those fetches. Binance and Yahoo are free endpoints and there is
//     no reason to hammer them for work that is not time critical.
//   - It never invents an outcome. evaluateOutcome's coverage guard leaves a
//     signal pending when the candles do not span its window, and that is the
//     correct answer — "unobserved" is not "expired".
const db = require('./db');
const timing = require('./signalTiming');
const marketData = require('./marketData');

const SWEEP_MS = Number(process.env.RESOLVER_SWEEP_MS || 5 * 60 * 1000);
const BATCH = Number(process.env.RESOLVER_BATCH || 400);
const FETCH_GAP_MS = Number(process.env.RESOLVER_FETCH_GAP_MS || 250);
// How far back a candle request reaches. Anything whose window closed longer
// ago than this can never be scored, so it is skipped rather than re-fetched.
const FETCH_BARS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running = false;
let timer = null;
let stats = { sweeps: 0, resolved: 0, stillPending: 0, unreachable: 0, beyondReach: 0, lastRun: null, lastError: null };

async function sweepOnce() {
  if (running) return stats; // never overlap; a slow sweep must not stack
  running = true;
  const now = Date.now();
  let resolved = 0, stillPending = 0, unreachable = 0;

  try {
    const all = db.getUnresolved(now, BATCH);

    // Drop anything already past the point of being knowable. A fetch reaches
    // back FETCH_BARS candles; once a signal's window is older than that, no
    // request can recover the bars that would decide it. Without this filter
    // the sweep would re-fetch the same dead backlog every few minutes for
    // ever, burning free-tier API calls to learn nothing.
    const rows = all.filter((r) => {
      const tfMs = timing.tfMs(r.timeframe || '15m');
      return (now - r.valid_until) < FETCH_BARS * tfMs;
    });
    const beyondReach = all.length - rows.length;

    if (!rows.length) {
      stats = {
        ...stats, sweeps: stats.sweeps + 1, beyondReach,
        lastRun: new Date().toISOString(),
      };
      return stats;
    }

    const groups = new Map();
    for (const r of rows) {
      const key = `${r.symbol}|${r.timeframe || '15m'}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }

    for (const [key, list] of groups) {
      const [symbol, tf] = key.split('|');
      let candles = [];
      try {
        // 1000 bars reaches back as far as the sources allow, which is what
        // decides whether an older signal is still judgeable at all.
        candles = await marketData.fetchCandles(symbol, tf, 1000);
      } catch {
        unreachable += list.length;
        continue;
      }

      for (const s of list) {
        if (!timing.isTrackable(s)) continue;
        if (s.outcome === 'pending') {
          const r = timing.evaluateOutcome(s, candles, now);
          if (r.outcome !== 'pending') {
            db.setOutcome(s.id, r.outcome, r.resolved_at, r.resolved_bars);
            resolved += 1;
          } else {
            stillPending += 1;
          }
        }
        // The A/B challenger rides on the same signal and the same candles;
        // only its levels differ.
        if (s.alt_outcome === 'pending' && s.alt_target_price != null) {
          const r = timing.evaluateOutcome(
            {
              ...s,
              target_price: s.alt_target_price,
              stop_loss: s.alt_stop_loss,
              arm_price: s.alt_arm_price ?? null,
            },
            candles, now,
          );
          if (r.outcome !== 'pending') {
            db.setAltOutcome(s.id, r.outcome, r.resolved_at, r.resolved_bars);
          }
        }
      }
      await sleep(FETCH_GAP_MS);
    }

    stats = {
      sweeps: stats.sweeps + 1,
      resolved: stats.resolved + resolved,
      stillPending,
      unreachable,
      beyondReach,
      lastRun: new Date().toISOString(),
      lastError: null,
    };
    if (resolved) console.log(`[resolver] scored ${resolved} signals (${stillPending} not yet observable)`);
  } catch (err) {
    stats = { ...stats, lastError: err.message, lastRun: new Date().toISOString() };
    console.error('[resolver] sweep failed:', err.message);
  } finally {
    running = false;
  }
  return stats;
}

function start() {
  if (timer) return;
  // A short delay so a sweep never competes with server startup.
  setTimeout(() => { sweepOnce(); }, 10_000);
  timer = setInterval(sweepOnce, SWEEP_MS);
  if (timer.unref) timer.unref(); // never hold the process open on its own
  console.log(`[resolver] background outcome resolver on, every ${Math.round(SWEEP_MS / 1000)}s`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, sweepOnce, getStats: () => ({ ...stats }) };
