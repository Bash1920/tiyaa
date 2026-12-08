// SQLite persistence using Node's built-in node:sqlite (Node 22.13+/24, zero deps).
// Mirrors the Postgres/TimescaleDB schema from the design doc at MVP scale.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'tiyaa.db');
const db = new DatabaseSync(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS market_data (
    symbol TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
    volume INTEGER NOT NULL DEFAULT 0,
    timeframe TEXT NOT NULL DEFAULT '5m',
    source TEXT DEFAULT 'yahoo',
    PRIMARY KEY (symbol, timeframe, timestamp)
  );
  CREATE INDEX IF NOT EXISTS idx_md_symbol_time ON market_data(symbol, timeframe, timestamp DESC);

  CREATE TABLE IF NOT EXISTS trading_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    signal_type TEXT NOT NULL CHECK (signal_type IN ('BUY','SELL','HOLD','ERROR')),
    entry_price REAL, target_price REAL, stop_loss REAL,
    confidence REAL, risk_reward_ratio REAL,
    timeframe TEXT, reason TEXT,
    patterns_detected TEXT,  -- JSON array
    model_version TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_sig_symbol_time ON trading_signals(symbol, created_at DESC);
`);

// Migration: add signal-lifecycle columns to existing databases (CREATE TABLE
// IF NOT EXISTS won't add them). Ignore "duplicate column" on fresh schemas.
for (const col of [
  'signal_epoch INTEGER',
  'valid_until INTEGER',
  'bars_valid INTEGER',
  "outcome TEXT DEFAULT 'pending'",
  'resolved_at INTEGER',
  'resolved_bars INTEGER',
  'bar_time INTEGER',
  // Parallel exit-profile A/B. The signal (direction, entry, confidence) is
  // shared; only the exits differ, so both profiles are scored on exactly the
  // same trades in the same market. alt_* holds the profile that is NOT live.
  'exit_profile TEXT',
  'alt_profile TEXT',
  'alt_target_price REAL',
  'alt_stop_loss REAL',
  'alt_risk_reward_ratio REAL',
  "alt_outcome TEXT",
  'alt_resolved_at INTEGER',
  'alt_resolved_bars INTEGER',
  // Moving-stop profiles need the level at which the stop jumps to entry. Stored
  // per side because the live profile and the challenger can differ in whether
  // their stop moves at all.
  'arm_price REAL',
  'alt_arm_price REAL',
  // The checklist verdict, persisted. It used to be computed, rendered, and
  // discarded — which meant the one question that actually matters, "how are my
  // TAKE signals doing?", could not be asked of the record at all. Every
  // measurement of the gate had to reconstruct it from a proxy.
  'verdict TEXT',
  'check_score INTEGER',
  'check_max INTEGER',
  'checks_failed TEXT',
  // Which engine produced this row. Without it the history cannot be grouped
  // by engine — which is how the rules engine ran up 13,500 losing signals
  // before anyone could count them per-engine. model_version is a poor proxy:
  // SMC reports 'smc:1h->4h' (CRT, now removed, reported 'crt-tbs:1h->4h'), so it varies with configuration.
  'engine TEXT',
]) {
  try { db.exec(`ALTER TABLE trading_signals ADD COLUMN ${col}`); } catch { /* already exists */ }
}
// Speeds up the one-signal-per-candle dedupe lookup.
try {
  db.exec('CREATE INDEX IF NOT EXISTS idx_sig_bar ON trading_signals(symbol, timeframe, bar_time, model_version)');
} catch { /* ignore */ }

const upsertCandle = db.prepare(`
  INSERT INTO market_data (symbol, timestamp, open, high, low, close, volume, timeframe, source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(symbol, timeframe, timestamp) DO UPDATE SET
    open=excluded.open, high=excluded.high, low=excluded.low,
    close=excluded.close, volume=excluded.volume
`);

function storeCandles(symbol, timeframe, candles, source = 'yahoo') {
  for (const c of candles) {
    upsertCandle.run(symbol, c.time, c.open, c.high, c.low, c.close, Math.round(c.volume || 0), timeframe, source);
  }
}

const timing = require('./signalTiming');

const insertSignal = db.prepare(`
  INSERT INTO trading_signals
    (symbol, timestamp, signal_type, entry_price, target_price, stop_loss,
     confidence, risk_reward_ratio, timeframe, reason, patterns_detected, model_version,
     signal_epoch, valid_until, bars_valid, outcome, bar_time,
     exit_profile, alt_profile, alt_target_price, alt_stop_loss, alt_risk_reward_ratio, alt_outcome,
     arm_price, alt_arm_price,
     verdict, check_score, check_max, checks_failed, engine)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  RETURNING id
`);

// The competing profile's levels for this same signal. Returns nulls when the
// engine emitted only one profile, or on HOLD (where levels are a flat +/-1%
// and identical across profiles, so there is nothing to compare).
function altVariant(s) {
  const variants = s.exit_variants;
  const live = s.exit_profile;
  if (!variants || !live) return null;
  const name = s.exit_challenger && variants[s.exit_challenger] && s.exit_challenger !== live
    ? s.exit_challenger
    : Object.keys(variants).find((k) => k !== live);
  if (!name) return null;
  if (s.signal !== 'BUY' && s.signal !== 'SELL') return null;
  return { name, ...variants[name] };
}

// One signal per candle per symbol/timeframe PER ENGINE. Auto-refresh
// re-analyzes every 20-30s; without this the same setup gets stored dozens of
// times, which clutters history and skews any win/loss statistics.
//
// model_version is part of the key because two engines legitimately produce a
// signal for the same bar — that pairing is the whole point of comparing them.
// Keying on (symbol, timeframe, bar_time) alone would let whichever ran first
// silently suppress the other, and the loser would look like it never fired.
const findBarSignal = db.prepare(`
  SELECT id FROM trading_signals
  WHERE symbol = ? AND timeframe = ? AND bar_time = ?
    AND COALESCE(model_version,'') = COALESCE(?,'') LIMIT 1
`);

function storeSignal(s) {
  const trackable = timing.isTrackable(s);
  const v = trackable ? timing.computeValidity(s.timeframe) : { signal_epoch: null, valid_until: null, bars_valid: null };

  // The candle this signal belongs to (floor of now to the timeframe).
  const tfMs = timing.tfMs(s.timeframe);
  const epoch = v.signal_epoch ?? Date.now();
  const barTime = Math.floor(epoch / tfMs) * tfMs;

  // Already recorded a signal for this candle? Keep the first, skip the rest.
  const existing = findBarSignal.get(s.symbol, s.timeframe ?? null, barTime, s.model_version ?? null);
  if (existing) return existing.id;

  const alt = altVariant(s);
  const row = insertSignal.get(
    s.symbol, s.timestamp, s.signal,
    s.entry_price ?? null, s.target_price ?? null, s.stop_loss ?? null,
    s.confidence ?? null, s.risk_reward_ratio ?? null, s.timeframe ?? null,
    s.reason ?? null, JSON.stringify(s.patterns_detected || []), s.model_version ?? null,
    v.signal_epoch, v.valid_until, v.bars_valid, trackable ? 'pending' : 'untracked', barTime,
    s.exit_profile ?? null,
    alt?.name ?? null, alt?.target_price ?? null, alt?.stop_loss ?? null,
    alt?.risk_reward_ratio ?? null, (alt && trackable) ? 'pending' : null,
    s.arm_price ?? null, alt?.arm_price ?? null,
    // The confirmation object is attached after the signal is built, so it may
    // legitimately be absent (raw-data analyses skip it). Nulls are honest here.
    s.confirmation?.verdict ?? null,
    s.confirmation?.score ?? null,
    s.confirmation?.max ?? null,
    s.confirmation
      ? JSON.stringify((s.confirmation.checks || []).filter((c) => !c.pass).map((c) => c.label))
      : null,
    s.engine ?? null
  );
  return row?.id;
}

const updateOutcome = db.prepare(`
  UPDATE trading_signals SET outcome = ?, resolved_at = ?, resolved_bars = ? WHERE id = ?
`);

// Fetch the stored signal for one bar from one engine. Used so a second engine
// can anchor to the same entry price rather than opening its own trade minutes
// later at a different level.
const selectBarSignal = db.prepare(`
  SELECT * FROM trading_signals
  WHERE symbol = ? AND timeframe = ? AND bar_time = ?
    AND COALESCE(model_version,'') = COALESCE(?,'') LIMIT 1
`);

function getBarSignal(symbol, timeframe, barTime, modelVersion) {
  return selectBarSignal.get(symbol, timeframe ?? null, barTime, modelVersion ?? null);
}

// Signals whose validity window has closed but which nobody has scored yet.
//
// Outcomes used to resolve only when someone opened that symbol's history, so a
// signal for an instrument you didn't look at sat pending until its candles
// aged out of the fetch window and became unjudgeable for ever.
//
// NEWEST first, deliberately. A large backlog of old rows is unjudgeable — the
// candles that would decide them are gone — and ordering oldest-first spends
// the whole batch on them while the recent, still-scoreable signals never get
// reached. Sorted this way the sweep always works on what it can actually
// resolve, and the dead tail is simply never revisited.
const selectUnresolved = db.prepare(`
  SELECT * FROM trading_signals
  WHERE valid_until IS NOT NULL AND valid_until < ?
    AND (outcome = 'pending' OR alt_outcome = 'pending')
  ORDER BY valid_until DESC
  LIMIT ?
`);

function getUnresolved(before, limit = 500) {
  return selectUnresolved.all(before, limit);
}

function setOutcome(id, outcome, resolvedAt, resolvedBars) {
  updateOutcome.run(outcome, resolvedAt ?? null, resolvedBars ?? null, id);
}

const updateAltOutcome = db.prepare(`
  UPDATE trading_signals SET alt_outcome = ?, alt_resolved_at = ?, alt_resolved_bars = ? WHERE id = ?
`);

function setAltOutcome(id, outcome, resolvedAt, resolvedBars) {
  updateAltOutcome.run(outcome, resolvedAt ?? null, resolvedBars ?? null, id);
}

const selectSignals = db.prepare(`
  SELECT * FROM trading_signals WHERE symbol = ? AND (? = '' OR timeframe = ?)
  ORDER BY created_at DESC LIMIT ?
`);

function getRecentSignals(symbol, timeframe = '', limit = 20) {
  return selectSignals.all(symbol, timeframe, timeframe, limit).map((row) => ({
    ...row,
    patterns_detected: safeParse(row.patterns_detected),
  }));
}

const selectCandles = db.prepare(`
  SELECT timestamp AS time, open, high, low, close, volume FROM market_data
  WHERE symbol = ? AND timeframe = ? ORDER BY timestamp DESC LIMIT ?
`);

function getCandles(symbol, timeframe, limit = 200) {
  return selectCandles.all(symbol, timeframe, limit).reverse();
}

function safeParse(s) {
  try { return JSON.parse(s); } catch { return []; }
}

module.exports = {
  db, storeCandles, storeSignal, setOutcome, setAltOutcome, getRecentSignals, getCandles,
  getBarSignal, getUnresolved,
};
