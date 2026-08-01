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

// Crop a captured screenshot to the chart region (if known) and scale it so the
// longest side is <= maxEdge. Uses OffscreenCanvas (MV3 service-worker safe).
// Cropping removes the site's toolbars/panels so the vision model sees only the
// candles; scaling keeps the token cost small.
async function cropAndScale(dataUrl, bounds, maxEdge, quality) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    let sx = 0, sy = 0, sw = bitmap.width, sh = bitmap.height;
    if (bounds && bounds.width > 50 && bounds.height > 50) {
      const dpr = bounds.dpr || 1; // captureVisibleTab is in physical px; rects are CSS px
      sx = Math.max(0, Math.round(bounds.left * dpr));
      sy = Math.max(0, Math.round(bounds.top * dpr));
      sw = Math.min(bitmap.width - sx, Math.round(bounds.width * dpr));
      sh = Math.min(bitmap.height - sy, Math.round(bounds.height * dpr));
    }
    const scale = Math.min(1, maxEdge / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, w, h);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const buf = await out.arrayBuffer();
    let bin = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch {
    return dataUrl; // fall back to the raw capture if processing fails
  }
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
        case 'analyze_image': {
          // Ask the page's content script for the chart region + symbol, and let
          // it hide our overlay panel before we capture.
          let bounds = null, detectedSymbol = null;
          try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            const info = await chrome.tabs.sendMessage(tab.id, { action: 'prepare_capture' });
            if (info?.ok) { bounds = info.bounds; detectedSymbol = info.symbol; }
          } catch { /* no content script on this page — capture full frame */ }

          await new Promise((r) => setTimeout(r, 150)); // let the panel hide

          // Capture the visible tab (activeTab granted by the action click).
          const rawDataUrl = await chrome.tabs.captureVisibleTab(null, {
            format: 'jpeg',
            quality: 92,
          });
          // Crop to the chart and scale down (keeps tokens small, image clean).
          const image = await cropAndScale(rawDataUrl, bounds, 1280, 0.85);
          const { visionProvider } = await getSettings();
          const body = await apiFetch('/api/v1/analysis/analyze-image', {
            method: 'POST',
            body: JSON.stringify({
              image,
              symbol: msg.symbol || detectedSymbol || undefined,
              timeframe: msg.timeframe || undefined,
              provider: visionProvider && visionProvider !== 'auto' ? visionProvider : undefined,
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
