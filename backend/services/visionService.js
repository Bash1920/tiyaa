// Screenshot mode: sends a chart image to a vision LLM and returns a structured
// chart read — the same mechanism Adirah.ai uses (screenshot -> AI).
//
// Three providers, selected by VISION_PROVIDER, the request `provider`, or
// auto-detected from whichever key is present:
//   groq   — FREE. GROQ_API_KEY from console.groq.com (qwen vision).
//   gemini — FREE, generous limits. GEMINI_API_KEY from aistudio.google.com/apikey.
//   claude — paid, highest quality. ANTHROPIC_API_KEY from console.anthropic.com.
const Anthropic = require('@anthropic-ai/sdk');
const db = require('./db');
const config = require('./config');

// Keys come from the in-app Settings panel (config store) first, then env vars.
const getGroqKey = () => config.get().groqApiKey || process.env.GROQ_API_KEY || '';
const getGeminiKey = () => config.get().geminiApiKey || process.env.GEMINI_API_KEY || '';
const getClaudeKey = () => config.get().claudeApiKey || process.env.ANTHROPIC_API_KEY || '';

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-opus-4-8';
// qwen3.6-27b is the vision-capable model on Groq's current free catalog
// (the Llama 4 vision models were retired from it).
const GROQ_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.6-27b';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
// 2.5-flash is the current free-tier vision model (2.0-flash free quota is
// often unavailable on new projects). Override with GEMINI_MODEL if needed.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

function getAnthropicClient() {
  return new Anthropic({ apiKey: getClaudeKey() || undefined });
}

function pickProvider(requested) {
  const p = (requested || config.get().visionProvider || process.env.VISION_PROVIDER || '').toLowerCase();
  if (p === 'groq') return 'groq';
  if (p === 'gemini' || p === 'google') return 'gemini';
  if (p === 'claude' || p === 'anthropic') return 'claude';
  // auto: prefer Gemini (most generous free limits), then Groq, then Claude
  if (getGeminiKey()) return 'gemini';
  if (getGroqKey()) return 'groq';
  return 'claude';
}

const ANALYST_INSTRUCTIONS = `You are an expert technical analyst reading a screenshot of a trading chart.
Analyze only what is visible in the image: candlestick/line patterns, trend structure,
support/resistance levels, volume if shown, and any visible indicators.

Rules:
- Read actual price levels from the axis labels when legible; if not legible, use null rather than guessing.
- When your signal is BUY or SELL, set entry_price to the latest visible price (last candle's close), and derive
  target_price and stop_loss from visible support/resistance levels — do NOT leave these null for a BUY/SELL.
- Be honest about uncertainty. If the chart is unclear or not a price chart, say so with signal HOLD and low confidence.
- This is educational analysis of chart structure, not financial advice, and you must not present it as a prediction.`;

// Structured-output schema (additionalProperties:false required; no numeric min/max allowed)
const CHART_READ_SCHEMA = {
  type: 'object',
  properties: {
    is_price_chart: { type: 'boolean' },
    signal: { type: 'string', enum: ['BUY', 'SELL', 'HOLD'] },
    confidence: { type: 'integer', description: '0-100, how strongly the visible evidence supports the signal' },
    trend: { type: 'string', enum: ['uptrend', 'downtrend', 'sideways', 'unclear'] },
    timeframe_guess: { type: ['string', 'null'], description: 'Timeframe if visible on the chart, else null' },
    symbol_guess: { type: ['string', 'null'], description: 'Ticker symbol if visible, else null' },
    patterns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          direction: { type: 'string', enum: ['bullish', 'bearish', 'neutral'] },
          location: { type: 'string', description: 'Where on the chart, e.g. "last 5 candles"' },
        },
        required: ['name', 'direction', 'location'],
        additionalProperties: false,
      },
    },
    support_levels: { type: 'array', items: { type: ['number', 'null'] } },
    resistance_levels: { type: 'array', items: { type: ['number', 'null'] } },
    last_price: { type: ['number', 'null'], description: 'Most recent price visible, else null' },
    entry_price: { type: ['number', 'null'] },
    target_price: { type: ['number', 'null'] },
    stop_loss: { type: ['number', 'null'] },
    narrative: { type: 'string', description: '3-6 sentence plain-language read of the chart' },
    caveats: { type: 'string', description: 'What is unclear or could invalidate this read' },
  },
  required: [
    'is_price_chart', 'signal', 'confidence', 'trend', 'timeframe_guess', 'symbol_guess',
    'patterns', 'support_levels', 'resistance_levels', 'last_price',
    'entry_price', 'target_price', 'stop_loss', 'narrative', 'caveats',
  ],
  additionalProperties: false,
};

function buildHint(symbol, timeframe) {
  return [
    symbol ? `The user says this chart is for symbol ${symbol}.` : '',
    timeframe ? `The user says the timeframe is ${timeframe}.` : '',
    'Analyze this trading chart screenshot.',
  ].filter(Boolean).join(' ');
}

function parseDataUrl(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('image must be a base64 data URL (png/jpeg/webp)');
  return { mediaType: m[1], data: m[2] };
}

// ---- Claude (Anthropic SDK, structured outputs) ----
async function analyzeWithClaude({ image, symbol, timeframe }) {
  const { mediaType, data } = parseDataUrl(image);
  let response;
  try {
    response = await getAnthropicClient().messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 4096, // structured JSON output is small; caps per-analysis cost
      thinking: { type: 'adaptive' },
      system: ANALYST_INSTRUCTIONS,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
          { type: 'text', text: buildHint(symbol, timeframe) },
        ],
      }],
      output_config: { format: { type: 'json_schema', schema: CHART_READ_SCHEMA } },
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/credit balance/i.test(msg)) {
      throw new Error(
        'Your Anthropic account has no API credits (console.anthropic.com → Plans & Billing). ' +
        'Tip: set GROQ_API_KEY in backend/.env for the free Groq provider instead.'
      );
    }
    if (err instanceof Anthropic.AuthenticationError || /api ?key|authentication|x-api-key/i.test(msg)) {
      throw new Error(
        'Claude API key not configured. Set ANTHROPIC_API_KEY in backend/.env, ' +
        'or set GROQ_API_KEY for the free Groq provider.'
      );
    }
    if (err instanceof Anthropic.RateLimitError) {
      throw new Error('Claude API rate limit hit — wait a moment and retry.');
    }
    throw err;
  }

  if (response.stop_reason === 'refusal') {
    throw new Error('The model declined to analyze this image.');
  }
  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) throw new Error('no text output from model');
  return {
    read: JSON.parse(textBlock.text),
    model: CLAUDE_MODEL,
    usage: {
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
    },
  };
}

// ---- Groq (free tier, OpenAI-compatible REST, Llama 4 vision) ----
async function analyzeWithGroq({ image, symbol, timeframe }) {
  const groqKey = getGroqKey();
  if (!groqKey) {
    throw new Error(
      'Groq key not set. Get a free key at console.groq.com → API Keys and ' +
      'paste it into the Settings panel (or backend/.env).'
    );
  }
  parseDataUrl(image); // validate format

  // Instructions go in the user turn (some Groq vision models reject
  // system messages combined with images).
  const prompt = `${ANALYST_INSTRUCTIONS}

${buildHint(symbol, timeframe)}

Respond with ONLY a JSON object (no markdown, no prose) matching exactly this schema:
${JSON.stringify(CHART_READ_SCHEMA.properties, null, 1)}
All of these keys are required; use null where a value is not readable from the chart.`;

  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${groqKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      // Groq counts reserved max_tokens against the free tier's 8000 tokens/min
      // limit, so this must stay well under it. With reasoning_effort:'none'
      // the JSON output is only ~300-500 tokens, so 2000 is ample headroom.
      max_tokens: 2000,
      temperature: 0.2,
      // Disable/hide the model's chain-of-thought so it spends its budget on the
      // JSON, not on <think> text (which also breaks json_object mode).
      reasoning_effort: 'none',
      reasoning_format: 'hidden',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: image } },
          { type: 'text', text: prompt },
        ],
      }],
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new Error('Groq API key invalid. Check GROQ_API_KEY in backend/.env (free keys: console.groq.com).');
    }
    // Both a per-minute exhaustion (429) and a single-request-over-limit
    // ("Request too large … tokens per minute") are the free tier's TPM cap —
    // it's a rate/quota issue, not the image size.
    if (res.status === 429 || res.status === 413 || /tokens per minute|rate limit|request too large/i.test(msg)) {
      const wait = /try again in ([\d.]+)s/i.exec(msg)?.[1];
      throw new Error(
        `Groq free-tier per-minute token limit reached${wait ? ` — wait ${Math.ceil(+wait)}s` : ' — wait a minute'} and retry. ` +
        `(Add an Anthropic key and set VISION_PROVIDER=claude to avoid the free limit.)`
      );
    }
    throw new Error(`Groq API error: ${msg}`);
  }

  const choice = body.choices?.[0] || {};
  const text = choice.message?.content || '';
  if (choice.finish_reason === 'length') {
    throw new Error('The AI response was cut off (chart too complex). Try again, or zoom the chart in a bit before capturing.');
  }
  return {
    read: extractJson(text),
    model: GROQ_MODEL,
    usage: {
      input_tokens: body.usage?.prompt_tokens ?? null,
      output_tokens: body.usage?.completion_tokens ?? null,
    },
  };
}

// ---- Gemini (free tier, Google Generative Language API, vision) ----
async function analyzeWithGemini({ image, symbol, timeframe }) {
  const geminiKey = getGeminiKey();
  if (!geminiKey) {
    throw new Error(
      'Gemini key not set. Get a free key at aistudio.google.com/apikey and ' +
      'paste it into the Settings panel (or backend/.env).'
    );
  }
  const { mediaType, data } = parseDataUrl(image);

  const prompt = `${ANALYST_INSTRUCTIONS}

${buildHint(symbol, timeframe)}

Respond with ONLY a JSON object (no markdown) matching exactly these keys:
${JSON.stringify(CHART_READ_SCHEMA.properties, null, 1)}
All keys are required; use null where a value is not readable from the chart.`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${geminiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{
        parts: [
          { inline_data: { mime_type: mediaType, data } },
          { text: prompt },
        ],
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 2048,
        // 2.5-flash is a thinking model; disable thinking so the whole budget
        // goes to the JSON (faster, cheaper, no truncation). Ignored by 2.0.
        thinkingConfig: { thinkingBudget: 0 },
      },
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || `HTTP ${res.status}`;
    if (res.status === 400 && /api.?key|API_KEY_INVALID/i.test(msg)) {
      throw new Error('Gemini API key invalid. Check GEMINI_API_KEY in backend/.env (free key: aistudio.google.com/apikey).');
    }
    if (res.status === 429) {
      throw new Error('Gemini free-tier rate limit reached — wait a minute and retry.');
    }
    throw new Error(`Gemini API error: ${msg}`);
  }

  const cand = body.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) throw new Error('Gemini returned no content (possibly blocked by a safety filter).');
  return {
    read: extractJson(text),
    model: GEMINI_MODEL,
    usage: {
      input_tokens: body.usageMetadata?.promptTokenCount ?? null,
      output_tokens: body.usageMetadata?.candidatesTokenCount ?? null,
    },
  };
}

// Groq/Gemini output is not schema-enforced; parse defensively.
function extractJson(text) {
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/g, '') // reasoning models, if not hidden
    .replace(/```(?:json)?/g, '')
    .trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error('model did not return valid JSON');
}

// ---- Shared entry point ----
async function analyzeChartImage({ image, symbol, timeframe, provider }) {
  const chosen = pickProvider(provider);
  const analyze = { groq: analyzeWithGroq, gemini: analyzeWithGemini, claude: analyzeWithClaude }[chosen];
  const { read, model, usage } = await analyze({ image, symbol, timeframe });

  const result = {
    ...read,
    signal: read.is_price_chart === false ? 'HOLD' : (read.signal || 'HOLD'),
    confidence: Number(read.confidence) || 0,
    symbol: symbol || read.symbol_guess || 'UNKNOWN',
    timeframe: timeframe || read.timeframe_guess || 'unknown',
    reason: read.narrative,
    patterns_detected: (read.patterns || []).map((p) => p?.name).filter(Boolean),
    provider: chosen,
    model_version: `vision:${model}`,
    usage,
    timestamp: new Date().toISOString(),
  };

  try {
    db.storeSignal({
      symbol: result.symbol,
      timestamp: result.timestamp,
      signal: ['BUY', 'SELL', 'HOLD'].includes(result.signal) ? result.signal : 'HOLD',
      entry_price: read.entry_price ?? null,
      target_price: read.target_price ?? null,
      stop_loss: read.stop_loss ?? null,
      confidence: result.confidence,
      timeframe: result.timeframe,
      reason: read.narrative,
      patterns_detected: result.patterns_detected,
      model_version: result.model_version,
    });
  } catch (e) {
    console.error('vision signal store failed:', e.message);
  }

  return result;
}

// Masked status for the Settings panel (never returns full keys).
function keyStatus() {
  const mask = (k) => (k ? { set: true, hint: `${k.slice(0, 4)}…${k.slice(-4)}` } : { set: false });
  return {
    provider: config.get().visionProvider || 'auto',
    active: pickProvider(),
    gemini: mask(getGeminiKey()),
    groq: mask(getGroqKey()),
    claude: mask(getClaudeKey()),
  };
}

module.exports = { analyzeChartImage, keyStatus };
