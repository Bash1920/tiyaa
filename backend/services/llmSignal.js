// LLM signal engine — an ALTERNATIVE ENTRY SOURCE to the rule engine.
//
// It is deliberately built to be comparable, not to look good:
//   - same instrument, same candles, same bar as the rule signal
//   - it decides DIRECTION and CONFIDENCE only; entry/target/stop are computed
//     from ATR by the same arithmetic the rule engine uses, so any measured
//     difference is attributable to the decision and not to exit geometry
//   - temperature 0 and a fixed prompt, because a signal source that answers
//     differently on identical input cannot be traded systematically
//
// It is fed NUMBERS, not a chart image: an image costs ~20x the tokens, renders
// inconsistently, and adds a dependency on how the chart happens to look. The
// model sees exactly what the rule engine sees.
//
// HONEST LIMITATION, stated here because it cannot be engineered away: this
// cannot be backtested. These models were trained on data covering any historical
// window we would test on, so a replay may reflect memory of what happened rather
// than judgement about what was likely. Only FORWARD results — signals generated
// before the outcome existed — mean anything. Treat every number from this engine
// as provisional until it has a few hundred forward-resolved signals.
const config = require('./config');

const getGroqKey = () => config.get().groqApiKey || process.env.GROQ_API_KEY || '';
const getGeminiKey = () => config.get().geminiApiKey || process.env.GEMINI_API_KEY || '';

const GROQ_MODEL = process.env.LLM_SIGNAL_GROQ_MODEL || 'qwen/qwen3.6-27b';
const GEMINI_MODEL = process.env.LLM_SIGNAL_GEMINI_MODEL || 'gemini-2.5-flash';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

const INSTRUCTIONS = `You are a systematic trading analyst. You are given recent OHLCV candles and computed indicators for one instrument on one timeframe.

Decide the direction for the NEXT few bars.

Rules:
- Answer BUY, SELL, or HOLD. Choose HOLD when there is no clear edge; a wrong directional call costs more than a missed one.
- confidence is 50-95. Use 50-60 when marginal, above 75 only when several independent things agree.
- Judge only from the data given. Do not assume news, and do not reference anything outside this payload.
- reason must cite the specific evidence you used, in under 25 words.

Return ONLY this JSON, no prose:
{"signal":"BUY|SELL|HOLD","confidence":<number>,"reason":"<string>"}`;

function pickProvider(requested) {
  const p = (requested || config.get().visionProvider || process.env.VISION_PROVIDER || '').toLowerCase();
  if (p === 'groq') return getGroqKey() ? 'groq' : 'gemini';
  if (p === 'gemini' || p === 'google') return getGeminiKey() ? 'gemini' : 'groq';
  if (getGeminiKey()) return 'gemini';
  if (getGroqKey()) return 'groq';
  return null;
}

function extractJson(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/```(?:json)?/g, '')
    .trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error('model did not return valid JSON');
}

const n = (v, dp = 2) => (v == null || !Number.isFinite(+v) ? null : +(+v).toFixed(dp));

// Compact, token-cheap payload. Only the last 60 bars: beyond that the model
// pays for context it demonstrably cannot use, and the indicators already
// summarise the longer history.
function buildPayload(symbol, timeframe, candles, indicators) {
  const dp = candles[candles.length - 1].close >= 1000 ? 2 : 5;
  const rows = candles.slice(-60).map((c) => [n(c.open, dp), n(c.high, dp), n(c.low, dp), n(c.close, dp)]);
  return JSON.stringify({
    symbol,
    timeframe,
    note: 'candles oldest->newest, each [open,high,low,close]',
    indicators: {
      rsi: n(indicators?.rsi, 2),
      macd: n(indicators?.macd, 4),
      macd_signal: n(indicators?.macd_signal, 4),
      sma_20: n(indicators?.sma_20, dp),
      sma_50: n(indicators?.sma_50, dp),
      atr: n(indicators?.atr, dp),
    },
    candles: rows,
  });
}

async function callGroq(payload) {
  const key = getGroqKey();
  if (!key) throw new Error('no Groq API key configured');
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_MODEL,
      temperature: 0,
      max_tokens: 400,
      // Reasoning tokens count against the free tier's per-minute budget and
      // buy nothing here — the answer is three fields.
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: INSTRUCTIONS },
        { role: 'user', content: payload },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Groq HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  return { text: body.choices?.[0]?.message?.content || '', model: GROQ_MODEL, usage: body.usage };
}

async function callGemini(payload) {
  const key = getGeminiKey();
  if (!key) throw new Error('no Gemini API key configured');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
      contents: [{ role: 'user', parts: [{ text: payload }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 400,
        thinkingConfig: { thinkingBudget: 0 },
        responseMimeType: 'application/json',
      },
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  return { text, model: GEMINI_MODEL, usage: body.usageMetadata };
}

/**
 * Ask the LLM for a direction on the same data the rule engine saw.
 * Returns { signal, confidence, reason, model_version, usage } — direction only.
 * Levels are computed by the caller so both engines share identical exit maths.
 */
async function getDirection({ symbol, timeframe, candles, indicators, provider }) {
  const chosen = pickProvider(provider);
  if (!chosen) throw new Error('no LLM API key configured (set Gemini or Groq in settings)');
  const payload = buildPayload(symbol, timeframe, candles, indicators);
  const { text, model, usage } = chosen === 'groq' ? await callGroq(payload) : await callGemini(payload);
  const out = extractJson(text);

  const side = String(out.signal || '').toUpperCase();
  if (!['BUY', 'SELL', 'HOLD'].includes(side)) {
    throw new Error(`model returned an unusable signal: ${JSON.stringify(out).slice(0, 120)}`);
  }
  let conf = Number(out.confidence);
  if (!Number.isFinite(conf)) conf = 50;
  conf = Math.min(95, Math.max(50, conf));

  return {
    signal: side,
    confidence: Math.round(conf * 10) / 10,
    reason: String(out.reason || '').slice(0, 200),
    model_version: `llm:${model}`,
    provider: chosen,
    usage,
  };
}

// Which provider keys are configured, masked. Lives here because this is the
// only remaining consumer of them; the settings page and the diagnostics probe
// both read it.
function keyStatus() {
  const mask = (k) => (k ? { set: true, hint: `${k.slice(0, 4)}…${k.slice(-4)}` } : { set: false });
  return {
    provider: config.get().visionProvider || 'auto',
    active: pickProvider(),
    gemini: mask(getGeminiKey()),
    groq: mask(getGroqKey()),
  };
}

module.exports = { getDirection, pickProvider, keyStatus };
