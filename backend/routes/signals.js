const express = require('express');
const router = express.Router();
const db = require('../services/db');
const marketData = require('../services/marketData');
const timing = require('../services/signalTiming');

// GET /api/v1/signals/:symbol?timeframe=5m&limit=20
// Resolves any pending signals against fresh candles (Won/Lost/Expired) and
// returns each with timing/freshness fields.
router.get('/:symbol', async (req, res) => {
  try {
    // Look up by canonical name so asking for BTCUSD.P returns the same
    // history as BTC-USD — they are the same instrument.
    const symbol = marketData.canonicalSymbol(req.params.symbol);
    const { timeframe = '', limit = 20 } = req.query;
    const signals = db.getRecentSignals(symbol, timeframe, Math.min(+limit || 20, 100));
    const now = Date.now();

    // Resolve pending, trackable signals — one candle fetch per timeframe.
    const candleCache = {};
    for (const s of signals) {
      const needsMain = s.outcome === 'pending';
      const needsAlt = s.alt_outcome === 'pending' && s.alt_target_price != null;
      if ((!needsMain && !needsAlt) || !timing.isTrackable(s)) continue;
      const tf = s.timeframe || '15m';
      if (!(tf in candleCache)) {
        try { candleCache[tf] = await marketData.fetchCandles(symbol, tf, 300); }
        catch { candleCache[tf] = []; }
      }
      if (needsMain) {
        const r = timing.evaluateOutcome(s, candleCache[tf], now);
        if (r.outcome !== 'pending') {
          db.setOutcome(s.id, r.outcome, r.resolved_at, r.resolved_bars);
          Object.assign(s, r);
        }
      }
      // Score the competing profile on the SAME candles by swapping in its
      // levels — identical signal, identical bars, only the exits differ.
      // arm_price must be swapped too: it is what makes a moving-stop profile
      // move, and inheriting the live side's would score the wrong rule.
      if (needsAlt) {
        const r = timing.evaluateOutcome(
          {
            ...s,
            target_price: s.alt_target_price,
            stop_loss: s.alt_stop_loss,
            arm_price: s.alt_arm_price ?? null,
          },
          candleCache[tf], now,
        );
        if (r.outcome !== 'pending') {
          db.setAltOutcome(s.id, r.outcome, r.resolved_at, r.resolved_bars);
          s.alt_outcome = r.outcome;
        }
      }
    }

    const data = signals.map((s) => timing.enrich(s, now));
    res.json({ success: true, data, count: data.length });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch signals', details: err.message });
  }
});

module.exports = router;
