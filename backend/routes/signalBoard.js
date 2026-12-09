// GET /api/v1/signal-board/:symbol
//
// Tiyaa's default engine (SMC) run on each timeframe for one instrument, with
// entry, stop and target, plus what that engine has MEASURED on that
// timeframe, so a reader sees how far to trust each line.
//
// READ-ONLY: unlike /analysis it never stores a signal, so browsing twenty
// instruments does not add a hundred unscored rows to the track record.
//
// Deliberately NO combined score across timeframes. Every aggregate "N of 5
// agree" tried in this project carried no information (DEVELOPMENT.md), so
// each timeframe stands on its own.
const express = require('express');
const marketData = require('../services/marketData');
const { runPythonAnalysis, withTiming } = require('../services/analysisService');
const checklist = require('../services/checklist');

const router = express.Router();

// SMC reads its bias from the next timeframe up (5m->15m, 15m->1h, 1h->4h,
// 4h->1D, 1d->1W); weekly has none, so it is not on the board.
const FRAMES = ['5m', '15m', '1h', '4h', '1d'];
const BARS = 300;
// SMC by default; ?engine=rules also works. The LLM engine is left out: five
// Groq calls per refresh would burn the free quota in minutes.
const ENGINES = ['smc', 'rules'];
const cache = new Map();
const CACHE_MS = 30_000;

async function frame(symbol, tf, ENGINE) {
  try {
    const { candles, source } = await marketData.fetchCandlesWithSource(symbol, tf, BARS);
    if (candles.length < 20) return { timeframe: tf, error: `only ${candles.length} candles` };
    const sig = withTiming(await runPythonAnalysis(symbol, tf, candles, ENGINE));
    const check = checklist.build(sig, symbol, tf, ENGINE);
    const measured = checklist.TF_TOTALS[tf]?.[ENGINE];
    const oos = checklist.TF_TOTALS[tf]?.oos?.[ENGINE];
    const cell = checklist.CELLS[tf]?.[ENGINE]?.[checklist.baseSymbol(symbol)] || null;
    return {
      timeframe: tf,
      source,
      last_close: candles.at(-1).close,
      last_time: candles.at(-1).time,
      signal: sig.signal,
      entry: sig.entry_price,
      stop: sig.stop_loss,
      target: sig.target_price,
      rr: sig.risk_reward_ratio,
      reason: sig.reason,
      freshness: sig.freshness || null,
      valid_until: sig.valid_until_iso || null,
      bars_left: sig.bars_left ?? null,
      htf: sig.smc?.htf || null,
      bias: sig.smc?.bias || null,
      rr_below_1: Boolean(sig.smc?.rr_below_1),
      measured: {
        timeframe_net_r: typeof measured === 'number' ? measured : null,
        timeframe_oos_r: typeof oos === 'number' ? oos : null,
        instrument_net_r: cell ? cell[0] : null,
        instrument_win_pct: cell ? cell[1] : null,
        note: checklist.TF_TOTALS[tf]?.note || null,
      },
      checklist: sig.signal === 'BUY' || sig.signal === 'SELL'
        ? { verdict: check.verdict, headline: check.headline, stop_pct: check.stop_pct, fee_r: check.fee_r }
        : null,
    };
  } catch (e) {
    return { timeframe: tf, error: e.message };
  }
}

router.get('/:symbol', async (req, res) => {
  const raw = String(req.params.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol is required' });
  const ENGINE = String(req.query.engine || 'smc').toLowerCase();
  if (!ENGINES.includes(ENGINE)) return res.status(400).json({ error: `engine must be one of ${ENGINES.join(', ')}` });
  const key = `${raw}|${ENGINE}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return res.json(hit.data);
  const frames = await Promise.all(FRAMES.map((tf) => frame(raw, tf, ENGINE)));
  const data = {
    symbol: raw,
    canonical: marketData.canonicalSymbol(raw),
    resolved: marketData.resolveSymbol(raw),
    engine: ENGINE,
    frames,
    timestamp: new Date().toISOString(),
  };
  cache.set(key, { at: Date.now(), data });
  res.json(data);
});

module.exports = router;
