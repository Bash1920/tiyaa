// Candle store: SQLite via Node's built-in node:sqlite (Node 22.13+/24, zero deps).
// Every candle read is kept here, so data already fetched survives a restart.
// (Older databases also hold a trading_signals table from the removed signal
// engines; nothing reads or writes it any more.)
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
`);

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

const selectCandles = db.prepare(`
  SELECT timestamp AS time, open, high, low, close, volume FROM market_data
  WHERE symbol = ? AND timeframe = ? ORDER BY timestamp DESC LIMIT ?
`);

function getCandles(symbol, timeframe, limit = 200) {
  return selectCandles.all(symbol, timeframe, limit).reverse();
}

module.exports = { db, storeCandles, getCandles };
