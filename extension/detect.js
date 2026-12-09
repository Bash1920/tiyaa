// Runs on chart sites. Reads the instrument and interval from the page (the
// address alone goes stale on single-page apps like TradingView) and tells the
// side panel when either changes. Reads only; it never clicks or types.
(() => {
  if (window.__tiyaaDetect) return;
  window.__tiyaaDetect = true;
  const T = self.TiyaaSym;
  const txt = (sel) => document.querySelector(sel)?.textContent?.trim() || '';

  function tradingview() {
    const fromUrl = T.fromUrlTitle(location.href, document.title);
    // The symbol button in the top toolbar follows symbol changes; the URL may not.
    let sym = '';
    for (const sel of ['#header-toolbar-symbol-search', '[data-name="legend-source-title"]', '[class*="symbolTitle"]']) {
      const t = txt(sel).toUpperCase();
      if (t && /^[A-Z0-9._!:&-]{1,24}$/.test(t)) { sym = t; break; }
    }
    // Keep the exchange prefix from the URL when the toolbar names the same symbol.
    if (sym && fromUrl?.raw && fromUrl.raw.toUpperCase().endsWith(`:${sym}`)) sym = fromUrl.raw;
    let tf = null;
    const box = document.querySelector('#header-toolbar-intervals');
    if (box) {
      const on = box.querySelector('[aria-checked="true"], [aria-pressed="true"], [class*="isActive"]');
      const cand = [on, ...box.querySelectorAll('button, div[data-value]')].filter(Boolean);
      for (const el of cand) {
        const v = (el.getAttribute('data-value') || el.textContent || '').trim();
        if (T.timeframe(v)) { tf = v; break; }
      }
    }
    tf = tf || new URLSearchParams(location.search).get('interval');
    const raw = sym || fromUrl?.raw;
    return raw ? { raw, symbol: T.normalize(raw), tfRaw: tf, site: location.hostname.replace(/^www\./, '') } : null;
  }

  // Indian broker pages print "NSE: RELIANCE" or similar near the price.
  function brokerText() {
    const body = (document.body?.innerText || '').slice(0, 20000);
    const m = body.match(/\b(NSE|BSE)\s*[:·]\s*([A-Z][A-Z0-9&-]{1,19})\b/);
    return m ? { raw: `${m[1]}:${m[2]}`, symbol: T.normalize(`${m[1]}:${m[2]}`), tfRaw: null, site: location.hostname.replace(/^www\./, '') } : null;
  }

  function detect() {
    const h = location.hostname;
    if (h.endsWith('tradingview.com')) return tradingview();
    const u = T.fromUrlTitle(location.href, document.title);
    if (u) return u;
    if (/groww\.in|upstox\.com|dhan\.co|kite\.zerodha\.com/.test(h)) return brokerText();
    return null;
  }

  let last = '';
  function tick() {
    let d = null;
    try { d = detect(); } catch { /* page in flux */ }
    const key = d ? `${d.symbol}|${d.tfRaw}` : '';
    if (key === last) return;
    last = key;
    if (!d) return;
    // After the extension is reloaded, a page opened before it still runs this old copy,
    // cut off from the extension: sending then throws "Extension context invalidated".
    // Stop quietly instead; reloading the page loads the new copy.
    if (!chrome.runtime?.id) { clearInterval(timer); return; }
    try {
      chrome.runtime.sendMessage({ type: 'tiyaa-detected', data: d }).catch(() => {});  // panel may be closed
    } catch { clearInterval(timer); }
  }

  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (msg?.type === 'tiyaa-detect') { let d = null; try { d = detect(); } catch { /* */ } reply(d); }
  });
  const timer = setInterval(tick, 1500);
  tick();
})();
