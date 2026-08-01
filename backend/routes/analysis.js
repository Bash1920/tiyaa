const express = require('express');
const router = express.Router();
const analysisService = require('../services/analysisService');
const timing = require('../services/signalTiming');
// visionService builds its Claude client on first use, so a missing API key
// only fails /analyze-image — the rules engine keeps working without one.

// POST /api/v1/analysis/analyze-chart
// Body: {symbol, timeframe?, lookbackPeriods?} — server fetches live data.
// Or:   {symbol, timeframe?, data: [OHLCV...]} — analyze caller-supplied candles.
router.post('/analyze-chart', async (req, res) => {
  try {
    const { symbol, lookbackPeriods = 200, data } = req.body || {};
    // Treat an absent OR empty timeframe as the default; only a non-empty,
    // unrecognised value is an error.
    const timeframe = (req.body?.timeframe || '5m');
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
      : await analysisService.analyzeSymbol(symbol, timeframe, lookbackPeriods);

    res.json({ success: true, data: result, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('analysis error:', err.message);
    res.status(500).json({ error: 'Analysis failed', details: err.message });
  }
});

// POST /api/v1/analysis/analyze-image
// Body: {image: dataURL, symbol?, timeframe?, includeRules?}
// Sends the chart screenshot to the Claude vision API; optionally also runs
// the numeric rules engine for the same symbol so callers get both reads.
const visionService = require('../services/visionService');
const { buildConfirmation } = require('../services/confirmation');

// LLM entry source, run head-to-head with the rule engine on the same bar.
// Kept off /analyze-chart on purpose: this costs an API call and is rate
// limited, so it must never fire on the auto-refresh loop.
router.post('/llm-signal', async (req, res) => {
  try {
    const symbol = req.body?.symbol;
    if (!symbol) return res.status(400).json({ error: 'symbol is required' });
    const timeframe = (req.body?.timeframe || '1h');
    if (!timing.isValidTimeframe(timeframe)) {
      return res.status(400).json({
        error: `unsupported timeframe: ${timeframe}`,
        details: `supported: ${timing.SUPPORTED_TIMEFRAMES.join(', ')}`,
      });
    }
    const out = await analysisService.analyzeSymbolWithLlm(
      symbol, timeframe, 200, req.body?.provider,
    );
    res.json({ success: true, data: out, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: 'llm signal failed', details: err.message });
  }
});

router.post('/analyze-image', async (req, res) => {
  try {
    const { image, symbol, timeframe, provider, includeRules = true } = req.body || {};
    if (!image) return res.status(400).json({ error: 'image (base64 data URL) is required' });

    const visionPromise = visionService.analyzeChartImage({ image, symbol, timeframe, provider });
    const rulesPromise = includeRules && symbol
      ? analysisService.analyzeSymbol(symbol, timeframe || '5m').catch((e) => ({ error: e.message }))
      : Promise.resolve(null);

    const [vision, rules] = await Promise.all([visionPromise, rulesPromise]);
    // Combined confirmation cross-checks the rule signal against the AI vision read.
    const confirmation = rules && !rules.error ? buildConfirmation(rules, vision) : null;
    res.json({ success: true, data: { vision, rules, confirmation }, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('vision analysis error:', err.message);
    res.status(500).json({ error: 'Vision analysis failed', details: err.message });
  }
});

module.exports = router;
