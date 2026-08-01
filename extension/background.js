// Service worker: proxies API calls to the local backend so content scripts
// on https pages avoid mixed-content/CORS issues, and holds the WebSocket.

const DEFAULTS = { backendUrl: 'http://localhost:3000', refreshSec: 30, minConfidence: 60, visionProvider: 'auto' };

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function apiFetch(path, options = {}) {
  const { backendUrl } = await getSettings();
  const res = await fetch(`${backendUrl}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.details || body.error || `HTTP ${res.status}`);
  return body;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.action) {
        case 'analyze': {
          const body = await apiFetch('/api/v1/analysis/analyze-chart', {
            method: 'POST',
            body: JSON.stringify({
              symbol: msg.symbol,
              timeframe: msg.timeframe || '5m',
            }),
          });
          sendResponse({ ok: true, data: body.data });
          break;
        }
        case 'llm_signal': {
          // Runs both engines server-side on the same bar and returns both.
          const body = await apiFetch('/api/v1/analysis/llm-signal', {
            method: 'POST',
            body: JSON.stringify({
              symbol: msg.symbol,
              timeframe: msg.timeframe || '1h',
            }),
          });
          sendResponse({ ok: true, data: body.data });
          break;
        }
        case 'signals': {
          const body = await apiFetch(
            `/api/v1/signals/${encodeURIComponent(msg.symbol)}?limit=${msg.limit || 10}`
          );
          sendResponse({ ok: true, data: body.data });
          break;
        }
        case 'health': {
          await apiFetch('/health');
          sendResponse({ ok: true });
          break;
        }
        case 'get_settings': {
          sendResponse({ ok: true, data: await getSettings() });
          break;
        }
        default:
          sendResponse({ ok: false, error: `unknown action: ${msg.action}` });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e.message });
    }
  })();
  return true; // async response
});
