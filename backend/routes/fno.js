// GET /api/v1/fno/:symbol?expiry=YYYY-MM-DD&strikes=15
//
// Futures and option-chain snapshot for the Analyze page. Read-only and
// descriptive: it never writes a signal (see services/fno.js).
const express = require('express');
const marketData = require('../services/marketData');
const fno = require('../services/fno');

const router = express.Router();

router.get('/:symbol', async (req, res) => {
  const raw = String(req.params.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol is required' });
  try {
    const resolved = marketData.resolveSymbol(raw);
    const data = await fno.snapshot(resolved, {
      expiry: /^\d{4}-\d{2}-\d{2}$/.test(req.query.expiry || '') ? req.query.expiry : null,
      strikes: req.query.strikes,
    });
    res.json({ symbol: raw, resolved, ...data });
  } catch (e) {
    res.status(502).json({ available: false, error: 'F&O data fetch failed', details: e.message });
  }
});

module.exports = router;
