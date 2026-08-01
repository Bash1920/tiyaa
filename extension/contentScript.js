// Content script: detects the symbol on supported trading sites and renders
// a floating AI-signal panel that refreshes on an interval.

(() => {
  if (window.__tiyaaLoaded) return;
  window.__tiyaaLoaded = true;

  const state = {
    symbol: null,
    timeframe: '1h',
    refreshTimer: null,
    collapsed: false,
    settings: { refreshSec: 30, minConfidence: 60 },
  };

  // ---- Symbol detection per host ----
  function detectSymbol() {
    const host = location.hostname;
    const path = location.pathname;

    if (host.includes('tradingview.com')) {
      // Keep the EXCHANGE:SYMBOL form — the backend uses the prefix to route
      // (e.g. NSE:RELIANCE -> RELIANCE.NS, NSE:NIFTY -> ^NSEI).
      // /symbols/NSE-RELIANCE/ or /chart/?symbol=NSE%3ARELIANCE
      const m = path.match(/\/symbols\/([A-Z]+)-([A-Z0-9._]+)/i);
      if (m) return `${m[1].toUpperCase()}:${m[2].toUpperCase()}`;
      const qs = new URLSearchParams(location.search).get('symbol');
      if (qs) return decodeURIComponent(qs).toUpperCase();
      // Last resort: read it off the tab title. TradingView chart pages put the
      // LAST PRICE first ("64,433.50 BTCUSD.P — Unnamed — TradingView"), so a
      // naive leading-token match returns "64" and we end up analysing a
      // nonexistent instrument. Skip any leading price and require the symbol
      // to start with a letter.
      const title = document.title.match(/^(?:[\d.,]+\s+)?([A-Z][A-Z0-9._]{0,9})\b/);
      if (title) return title[1];
    }
    if (host.includes('finance.yahoo.com')) {
      const m = path.match(/\/quote\/([^/?]+)/);
      if (m) return decodeURIComponent(m[1]).toUpperCase();
    }
    if (host.includes('google.com')) {
      const m = path.match(/\/finance\/quote\/([^:]+):/);
      if (m) return m[1].toUpperCase();
    }
    if (host.includes('investing.com') || host.includes('stockcharts.com')) {
      const m = document.title.match(/\(([A-Z0-9.]{1,10})\)/);
      if (m) return m[1];
    }
    return null;
  }

  // ---- Panel UI (shadow DOM to isolate from page styles) ----
  let shadow, els = {};

  function buildPanel() {
    const hostEl = document.createElement('div');
    hostEl.id = 'tiyaa-root';
    document.documentElement.appendChild(hostEl);
    shadow = hostEl.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .panel {
          position: fixed; top: 90px; right: 16px; z-index: 2147483647;
          width: 280px; font: 12px/1.45 -apple-system, 'Segoe UI', sans-serif;
          background: #0e1117; color: #e6e6e6; border: 1px solid #2a2f3a;
          border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.45);
          user-select: none;
        }
        .head { display:flex; align-items:center; gap:8px; padding:8px 10px;
                cursor: grab; border-bottom:1px solid #2a2f3a; }
        .dot { width:8px; height:8px; border-radius:50%; background:#888; }
        .dot.live { background:#22c55e; }
        .title { font-weight:600; flex:1; }
        .btn { background:none; border:none; color:#9aa4b2; cursor:pointer; font-size:13px; padding:2px 4px; }
        .btn:hover { color:#fff; }
        .body { padding:10px; }
        .sig { display:flex; align-items:baseline; gap:10px; margin-bottom:6px; }
        .sig .side { font-size:20px; font-weight:800; }
        .side.BUY { color:#22c55e; } .side.SELL { color:#ef4444; }
        .side.HOLD, .side.ERROR { color:#eab308; }
        .conf { color:#9aa4b2; }
        .row { display:flex; justify-content:space-between; margin:2px 0; }
        .row .k { color:#9aa4b2; }
        .reason { margin-top:6px; color:#c3cad5; font-size:11px; }
        .pats { margin-top:6px; display:flex; flex-wrap:wrap; gap:4px; }
        .pat { background:#1c2333; border:1px solid #2f3b54; border-radius:99px;
               padding:1px 8px; font-size:10px; color:#8ab4ff; }
        .foot { padding:6px 10px; border-top:1px solid #2a2f3a; display:flex;
                justify-content:space-between; color:#6b7280; font-size:10px; }
        .err { color:#f87171; font-size:11px; padding:4px 0; }
        .hidden { display:none; }
        select { background:#1c2333; color:#e6e6e6; border:1px solid #2f3b54;
                 border-radius:6px; font-size:11px; padding:1px 4px; }
      </style>
      <div class="panel">
        <div class="head" id="drag">
          <span class="dot" id="dot"></span>
          <span class="title" id="sym">–</span>
          <select id="tf">
            <option value="5m">5m</option><option value="15m">15m</option>
            <option value="1h">1h</option><option value="1d">1d</option>
          </select>
          <button class="btn" id="refresh" title="Refresh">⟳</button>
          <button class="btn" id="toggle" title="Collapse">–</button>
          <button class="btn" id="close" title="Close (reopen via the toolbar icon or reload the page)">✕</button>
        </div>
        <div class="body" id="body">
          <div class="err hidden" id="err"></div>
          <div class="sig"><span class="side" id="side">…</span><span class="conf" id="conf"></span></div>
          <div class="row"><span class="k">Entry</span><span id="entry">–</span></div>
          <div class="row"><span class="k">Target</span><span id="target">–</span></div>
          <div class="row"><span class="k">Stop</span><span id="stop">–</span></div>
          <div class="row"><span class="k">RSI</span><span id="rsi">–</span></div>
          <div class="row"><span class="k">R:R · exits</span><span id="rr">–</span></div>
          <div class="reason" id="reason"></div>
          <div class="pats" id="pats"></div>
        </div>
        <div class="foot">
          <span>📊 rule-based signal · not financial advice</span>
          <span id="ts"></span>
        </div>
      </div>`;

    for (const id of ['dot','sym','tf','refresh','toggle','close','body','err','side','conf','entry','target','stop','rsi','reason','pats','ts','drag']) {
      els[id] = shadow.getElementById(id);
    }

    els.toggle.onclick = () => {
      state.collapsed = !state.collapsed;
      els.body.classList.toggle('hidden', state.collapsed);
      els.toggle.textContent = state.collapsed ? '+' : '–';
    };
    els.close.onclick = () => {
      if (state.refreshTimer) clearInterval(state.refreshTimer);
      hostEl.remove(); // dismiss for this page load; reload the page to bring it back
    };
    els.refresh.onclick = () => refresh(true);
    // Seed the dropdown FROM state, never the other way round. The markup lists
    // 5m first, so without this the panel displays "5m" while analysing on
    // whatever state.timeframe holds — a dropdown that lies about which
    // timeframe produced the levels on screen.
    els.tf.value = state.timeframe;
    els.tf.onchange = () => { state.timeframe = els.tf.value; refresh(true); };

    // drag to move
    let drag = null;
    const panel = shadow.querySelector('.panel');
    els.drag.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'SELECT' || e.target.tagName === 'BUTTON') return;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      panel.style.left = `${e.clientX - drag.dx}px`;
      panel.style.top = `${e.clientY - drag.dy}px`;
      panel.style.right = 'auto';
    });
    window.addEventListener('mouseup', () => (drag = null));
  }

  function fmt(v) {
    return v == null ? '–' : (+v >= 1000 ? (+v).toFixed(2) : (+v).toPrecision(5));
  }

  function render(sig) {
    els.err.classList.add('hidden');
    els.side.textContent = sig.signal;
    els.side.className = `side ${sig.signal}`;
    els.conf.textContent = `${sig.confidence}% confidence`;
    els.entry.textContent = fmt(sig.entry_price);
    els.target.textContent = fmt(sig.target_price);
    els.stop.textContent = fmt(sig.stop_loss);
    els.rsi.textContent = sig.indicators?.rsi ?? '–';
    // Name the exit model on the chart overlay too. This panel sits on top of
    // TradingView, where these levels get acted on — it is the last place that
    // should leave you guessing which model drew them.
    if (els.rr) {
      els.rr.textContent = sig.risk_reward_ratio != null
        ? `${sig.risk_reward_ratio} · ${sig.exit_profile || '?'}` : '–';
    }
    els.reason.textContent = sig.reason || '';
    els.pats.innerHTML = '';
    for (const p of sig.patterns_detected || []) {
      const chip = document.createElement('span');
      chip.className = 'pat';
      chip.textContent = p;
      els.pats.appendChild(chip);
    }
    els.ts.textContent = new Date().toLocaleTimeString();
    els.dot.classList.add('live');
  }

  function renderError(message) {
    els.err.textContent = message;
    els.err.classList.remove('hidden');
    els.dot.classList.remove('live');
  }

  async function refresh(manual = false) {
    const symbol = detectSymbol();
    if (!symbol) { renderError('No symbol detected on this page'); return; }
    if (symbol !== state.symbol) {
      state.symbol = symbol;
      els.sym.textContent = symbol;
    }
    if (manual) els.side.textContent = '…';
    try {
      const res = await chrome.runtime.sendMessage({
        action: 'analyze', symbol, timeframe: state.timeframe,
      });
      if (!res?.ok) throw new Error(res?.error || 'no response from backend');
      render(res.data);
    } catch (e) {
      renderError(`Backend unreachable: ${e.message}. Is the server running on localhost:3000?`);
    }
  }

  async function init() {
    try {
      const res = await chrome.runtime.sendMessage({ action: 'get_settings' });
      if (res?.ok) state.settings = { ...state.settings, ...res.data };
    } catch { /* defaults */ }

    buildPanel();
    refresh();
    state.refreshTimer = setInterval(refresh, Math.max(state.settings.refreshSec, 10) * 1000);

    // SPA navigation: re-detect symbol on URL change
    let lastUrl = location.href;
    new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        setTimeout(refresh, 800);
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  // Find the chart region so the background can crop the screenshot to just the
  // candles (TradingView etc. surround the chart with toolbars and panels that
  // confuse the vision model). Heuristic: the largest on-screen <canvas>.
  function findChartBounds() {
    let best = null, bestArea = 0;
    for (const cv of document.querySelectorAll('canvas')) {
      const r = cv.getBoundingClientRect();
      if (r.width < 250 || r.height < 180) continue;
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const area = r.width * r.height;
      if (area > bestArea) { bestArea = area; best = r; }
    }
    if (!best) return null;
    const left = Math.max(0, best.left), top = Math.max(0, best.top);
    const width = Math.min(innerWidth, best.right) - left;
    const height = Math.min(innerHeight, best.bottom) - top;
    if (width < 150 || height < 120) return null;
    return { left, top, width, height, dpr: window.devicePixelRatio || 1 };
  }

  // Background asks us to prep before it captures the visible tab: hide our own
  // panel (so it isn't in the shot) and report the chart bounds + symbol.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'prepare_capture') {
      const host = document.getElementById('tiyaa-root');
      if (host) {
        host.style.visibility = 'hidden';
        setTimeout(() => { host.style.visibility = ''; }, 2500);
      }
      sendResponse({ ok: true, bounds: findChartBounds(), symbol: detectSymbol() });
      return true;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
