const express = require('express');
const router = express.Router();
const marketData = require('../services/marketData');
const timing = require('../services/signalTiming');

// GET /api/v1/market-data/:symbol?timeframe=1h&limit=200
router.get('/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { limit = 200 } = req.query;
    const timeframe = (req.query.timeframe || '1h');
    if (!timing.isValidTimeframe(timeframe)) {
      return res.status(400).json({
        error: `unsupported timeframe: ${timeframe}`,
        details: `supported: ${timing.SUPPORTED_TIMEFRAMES.join(', ')}`,
      });
    }
    const sym = symbol.toUpperCase();
    const { candles, source } = await marketData.fetchCandlesWithSource(sym, timeframe, Math.min(+limit || 200, 1000));
    res.json({ success: true, symbol: sym, timeframe, source, count: candles.length, data: candles });
  } catch (err) {
    res.status(502).json({ error: 'Market data fetch failed', details: err.message });
  }
});

module.exports = router;
