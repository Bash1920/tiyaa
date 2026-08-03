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
    settings: { refreshSec: 30 },
  };

  // Chrome idles out the MV3 service worker after ~30s, and this panel refreshes
  // on roughly the same cadence, so a refresh regularly arrives while the worker
  // is being torn down. The message then rejects before any listener sees it.
  // Retrying briefly lets the worker finish waking, which is what makes the
  // panel stop needing a manual extension reload.
  //
  // Only pre-flight failures retry. "Port closed" is excluded on purpose: the
  // worker may already have issued the request, and a retry would repeat it.
  const WAKING_UP = /Could not establish connection|Receiving end does not exist/i;
  const napp = (ms) => new Promise((r) => setTimeout(r, ms));

  async function sendToWorker(msg, tries = 3) {
    let lastErr;
    for (let attempt = 0; attempt < tries; attempt += 1) {
      try {
        return await chrome.runtime.sendMessage(msg);
      } catch (e) {
        lastErr = e;
        if (attempt === tries - 1 || !WAKING_UP.test(e.message || '')) throw e;
        await napp(200 * (attempt + 1));
      }
    }
    throw lastErr;
  }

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
        .trend { margin-top:7px; border-top:1px solid #2a2f3a; padding-top:6px; }
        .trend .th { color:#6b7280; font-size:9px; letter-spacing:.05em;
                     text-transform:uppercase; margin-bottom:3px; }
        .trend .tr { display:flex; gap:6px; align-items:baseline; font-size:10px; padding:1px 0; }
        .trend .tr .a { width:34px; font-weight:700; }
        .trend .tr .l { flex:1; color:#c3cad5; }
        .trend .tr .v { color:#6b7280; font-size:9px; }
        .trend .tally { margin-top:4px; font-size:9px; color:#8b95a5; }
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
          <div class="trend" id="trend"></div>
          <div class="reason" id="reason"></div>
          <div class="pats" id="pats"></div>
        </div>
        <div class="foot">
          <span>📊 rule-based signal · not financial advice</span>
          <span id="ts"></span>
        </div>
      </div>`;

    for (const id of ['dot','sym','tf','refresh','toggle','close','body','err','side','conf','entry','target','stop','rsi','reason','pats','ts','drag','trend']) {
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
    // Trend setup — every read the engine computed, not just the MA cross the
    // checklist uses. The tally is shown WITHOUT a confidence framing: measured
    // across 3047 signals it has no relationship to the outcome (r = -0.0009),
    // so styling it as a score would invent certainty the data denies.
    if (els.trend) {
      const t = sig.trend_panel;
      if (!t || !t.reads) {
        els.trend.innerHTML = '';
      } else {
        const AR = { up: '▲', down: '▼', unknown: '–' };
        const CO = { up: '#22c55e', down: '#ef4444', unknown: '#6b7280' };
        els.trend.innerHTML = '<div class="th">Trend setup</div>'
          + t.reads.map((r) => {
              const vs = r.agrees === true ? '<span style="color:#22c55e">agrees</span>'
                       : r.agrees === false ? '<span style="color:#ef4444">against</span>' : '';
              return `<div class="tr"><span class="a" style="color:${CO[r.direction]}">`
                + `${AR[r.direction]} ${r.direction === 'unknown' ? '' : r.direction}</span>`
                + `<span class="l">${r.label.replace(/ \(.*\)/, '')}`
                + `${r.inverted ? ' <span style="color:#fbbf24">inv</span>' : ''}</span>`
                + `<span class="v">${vs}</span></div>`;
            }).join('')
          + `<div class="tally">${t.regime.state ? `regime: ${t.regime.state}` : ''}`
          + `${t.consensus.of ? ` · ${t.consensus.agree}/${t.consensus.of} agree — not a confidence score` : ''}</div>`;
      }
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
      const res = await sendToWorker({ action: 'analyze', symbol, timeframe: state.timeframe });
      if (!res?.ok) throw new Error(res?.error || 'no response from backend');
      render(res.data);
    } catch (e) {
      // Distinguish "the worker was asleep" from "your server is down". The old
      // message blamed the backend for both, which sends you debugging the wrong
      // thing — this panel refreshes on the same ~30s cadence Chrome uses to
      // idle out the service worker, so the two collide constantly.
      renderError(WAKING_UP.test(e.message || '')
        ? 'Extension worker was waking up — will retry on the next refresh.'
        : `Backend unreachable: ${e.message}. Is the server running on localhost:3000?`);
    }
  }

  async function init() {
    try {
      const res = await sendToWorker({ action: 'get_settings' });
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

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
