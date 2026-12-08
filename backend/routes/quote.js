// GET /api/v1/quote/status   — is Groww configured and signed in (no secrets)
// GET /api/v1/quote/:symbol  — live quote for an NSE/BSE stock or index
//
// Live quotes need the user's Groww Trade API keys (services/groww.js). Without
// them, or for a symbol Groww does not cover, this answers 404 and the Analyze
// page simply shows no live strip. Read-only.
const express = require('express');
const marketData = require('../services/marketData');
const groww = require('../services/groww');

const router = express.Router();

router.get('/status', (req, res) => res.json(groww.status()));

router.get('/:symbol', async (req, res) => {
  const raw = String(req.params.symbol || '').trim().toUpperCase();
  if (!groww.enabled()) return res.status(404).json({ available: false, reason: 'Groww is not configured' });
  const resolved = marketData.resolveSymbol(raw);
  if (!groww.covers(resolved)) return res.status(404).json({ available: false, reason: 'Not an NSE/BSE instrument' });
  try {
    res.json({ available: true, symbol: raw, resolved, ...(await groww.quote(resolved)), at: Date.now() });
  } catch (e) {
    res.status(502).json({ available: false, error: 'Live quote failed', details: e.message });
  }
});

module.exports = router;
