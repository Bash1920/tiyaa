const express = require('express');
const router = express.Router();
const config = require('../services/config');
const visionService = require('../services/visionService');

// GET /api/v1/settings — masked provider/key status for the Settings panel.
router.get('/', (_req, res) => {
  res.json({ success: true, data: visionService.keyStatus() });
});

// POST /api/v1/settings — update provider and/or keys. Keys take effect live.
// Body: { visionProvider?, geminiApiKey?, groqApiKey?, claudeApiKey? }
//   omit a field to leave it unchanged; send '' to clear it.
router.post('/', (req, res) => {
  const { visionProvider, geminiApiKey, groqApiKey, claudeApiKey } = req.body || {};
  const patch = {};
  if (visionProvider !== undefined) patch.visionProvider = visionProvider;
  if (geminiApiKey !== undefined) patch.geminiApiKey = geminiApiKey;
  if (groqApiKey !== undefined) patch.groqApiKey = groqApiKey;
  if (claudeApiKey !== undefined) patch.claudeApiKey = claudeApiKey;
  config.update(patch);
  res.json({ success: true, data: visionService.keyStatus() });
});

module.exports = router;
