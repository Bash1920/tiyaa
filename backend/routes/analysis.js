const express = require('express');
const router = express.Router();
const analysisService = require('../services/analysisService');
const timing = require('../services/signalTiming');

// POST /api/v1/analysis/analyze-chart
// Body: {symbol, timeframe?, lookbackPeriods?} — server fetches live data.
// Or:   {symbol, timeframe?, data: [OHLCV...]} — analyze caller-supplied candles.
router.post('/analyze-chart', async (req, res) => {
  try {
    const { symbol, lookbackPeriods = 200, data } = req.body || {};
    // Treat an absent OR empty timeframe as the default; only a non-empty,
    // unrecognised value is an error.
    const timeframe = (req.body?.timeframe || '1h');
    // 'rules' (default) or 'llm'. Explicit per request rather than a global
    // switch — an engine you have to remember to set is one you will forget.
    const engine = (req.body?.engine || 'rules').toLowerCase();
    if (!symbol) return res.status(400).json({ error: 'symbol is required' });
    // Reject unknown timeframes: silently falling back would label the signal
    // with a timeframe that doesn't match the data, and compute the validity
    // window from the wrong interval.
    if (!timing.isValidTimeframe(timeframe)) {
      return res.status(400).json({
        error: `unsupported timeframe: ${timeframe}`,
        details: `supported: ${timing.SUPPORTED_TIMEFRAMES.join(', ')}`,
      });
    }

    const result = Array.isArray(data) && data.length
      ? await analysisService.analyzeRawData(symbol, timeframe, data)
      : await analysisService.analyzeSymbol(symbol, timeframe, lookbackPeriods, engine);

    res.json({ success: true, data: result, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('analysis error:', err.message);
    res.status(500).json({ error: 'Analysis failed', details: err.message });
  }
});

module.exports = router;
