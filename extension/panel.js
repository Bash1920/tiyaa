// Tiyaa side panel: the instrument on the chart, its market direction, and the
// trader's TWS Scalping signal on 5m to daily with entry, stop and target.
// Follows the chart in the active tab on any site (unless pinned). Read-only.
const BASE = location.protocol === 'chrome-extension:' ? 'http://localhost:5055' : '';
const HAS_TABS = typeof chrome !== 'undefined' && !!chrome.tabs;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dec = (v) => { const a = Math.abs(+v); return !isFinite(a) || a >= 1 || a === 0 ? 2 : a >= 0.01 ? 4 : 6; };
const fnum = (v) => v == null || !isFinite(+v) ? '—' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: dec(v), maximumFractionDigits: dec(v) });
const hm = (t) => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const spin = (t) => `<div class="empty"><span class="spin"></span>${esc(t)}</div>`;
const START = `<p>Start Tiyaa in a terminal:</p><p><code>cd ~/"Tiyaa MCP" && ./start.sh</code></p>`;

const TFN = { '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1D' };
const S = { symbol: '', tf: '15m', pinned: false, detected: null };
let seq = 0, refresh = null, sent = null;   // sent: { symbol, at, d } sentiment cache
let last = null;                             // { b: TWS board, d: sentiment } for the symbol shown

// ---------------------------------------------------------------- data
async function get(path) {
  let r;
  try { r = await fetch(BASE + path); } catch {
    $('conn').className = 'dot bad';
    throw Object.assign(new Error('Tiyaa is not running (localhost:5055).'), { offline: true });
  }
  $('conn').className = 'dot ok';
  let d = null; try { d = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(d?.details || d?.error || `HTTP ${r.status}`);
  return d;
}

// ---------------------------------------------------------------- following the chart
async function activeTab() {
  if (!HAS_TABS) return null;
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t || null;
}
async function follow() {
  if (!HAS_TABS || document.hidden) return;
  const t = await activeTab();
  const d = t ? await self.tiyaaRead(t) : null;
  S.detected = d ? { ...d, tfInfo: TiyaaSym.timeframe(d.tfRaw) } : null;
  showDetected(t);
  if (d?.unsupported && !S.pinned && S.symbol) {
    // Don't leave the last instrument's signals up under a chart they don't belong to.
    S.symbol = ''; last = null; seq++; clearInterval(refresh);
    $('sym').value = '';
    $('out').innerHTML = `<div class="empty">${esc(d.raw)} is not covered. Open BTC, ETH, SOL, XRP… or gold against USDT, or type a symbol above.</div>`;
    return;
  }
  if (!d?.symbol || S.pinned) return;
  const tf = S.detected.tfInfo?.tf;
  if (d.symbol === S.symbol && (!tf || tf === S.tf)) return;
  S.symbol = d.symbol;
  if (tf) S.tf = tf;
  $('sym').value = S.symbol;
  $('tf').value = S.tf;
  load();                      // a new symbol or a new timeframe: read just that one
}
function showDetected(tab) {
  const d = S.detected;
  let host = ''; try { host = new URL(tab?.url || '').hostname.replace(/^www\./, ''); } catch { /* */ }
  if (S.pinned) { $('detected').innerHTML = `📌 Pinned to <b>${esc(S.symbol)}</b> · click 📌 to follow the chart`; return; }
  if (!d) { $('detected').textContent = host ? `No chart found on ${host}. Type a symbol above.` : 'Open a chart, or type a symbol above.'; return; }
  if (d.unsupported) { $('detected').innerHTML = `${esc(d.site)}: <b>${esc(d.raw)}</b> <span class="warn">not covered (BTC, ETH, SOL, XRP… and gold against USDT only)</span>`; return; }
  const t = d.tfInfo;
  const tf = !t ? '' : t.exact ? ` · ${esc(t.chart)}` : ` · ${esc(t.chart)} chart → ${esc(t.tf)}`;
  $('detected').innerHTML = `${esc(d.site || host)}: <b>${esc(d.raw)}</b>${String(d.raw).toUpperCase() !== d.symbol ? ` → ${esc(d.symbol)}` : ''}${tf}${d.how === 'page' ? ' <span class="warn">(read from the page: check it matches)</span>' : ''}`;
}

// ---------------------------------------------------------------- controls
$('f').onsubmit = (e) => {
  e.preventDefault();
  const v = $('sym').value.trim();
  if (!v) return;
  S.symbol = TiyaaSym.normalize(v) || v.toUpperCase();
  // A symbol other than the chart's pins the panel, so the chart does not take it back.
  S.pinned = !!(S.detected?.symbol && S.detected.symbol !== S.symbol);
  $('pin').classList.toggle('on', S.pinned);
  showDetected();
  load();
};
// Timeframe: follows the chart; pick one here for a typed symbol or a chart whose interval isn't readable.
$('tf').onchange = () => { S.tf = $('tf').value; load(); };
$('pin').onclick = () => {
  S.pinned = !S.pinned;
  $('pin').classList.toggle('on', S.pinned);
  if (S.pinned) showDetected(); else follow();
};

// ---------------------------------------------------------------- the view
function load() {
  clearInterval(refresh);
  $('open').href = `http://localhost:5055/fno?s=${encodeURIComponent(S.symbol)}`;
  $('tf').value = S.tf;
  if (!S.symbol) { $('out').innerHTML = '<div class="empty">Open a chart on any site, or type a symbol above.</div>'; return; }
  last = null;
  const my = ++seq;
  $('out').innerHTML = spin(`Reading ${S.symbol} on ${TFN[S.tf]}…`);
  fetchAll(my);
  refresh = setInterval(() => { if (!document.hidden) fetchAll(my); }, 60_000);
}
async function fetchAll(my) {
  const sym = S.symbol;
  let b;
  try { b = await get(`/tws/api/${encodeURIComponent(sym)}?tf=${S.tf}`); } catch (e) {
    if (my === seq) $('out').innerHTML = `<div class="err"><b>${esc(e.message)}</b>${e.offline ? START : ''}</div>`;
    return;
  }
  if (my !== seq) return;
  const d = sent?.symbol === sym ? sent.d : null;
  last = { b, d };
  render();
  if (!d || Date.now() - sent.at > 180_000) {
    try {
      const nd = await get(`/sentiment/api/${encodeURIComponent(sym)}`);
      sent = { symbol: sym, at: Date.now(), d: nd };
      if (my !== seq) return;
      last = { b, d: nd };
      render();
      badge(nd);
    } catch { if (my === seq && !d && last) { last.dErr = true; render(); } }
  }
}
async function badge(d) {
  if (!HAS_TABS || !chrome.action) return;
  const t = await activeTab();
  if (t) chrome.runtime.sendMessage({ type: 'tiyaa-badge', tabId: t.id, data: d }).catch(() => {});
}

const DIR = { bullish: ['▲ Bullish', 'up'], bearish: ['▼ Bearish', 'down'], mixed: ['– Mixed', 'warn'] };
// Target, per timeframe, from that timeframe's own trade: 2R from the signal's
// entry (2 x the distance to the stop at the signal). The sentiment's range edge
// replaces it only when it lies on the trade's side between 1R and 2R from the
// entry, i.e. a level the move should meet first. Never below a buy's entry or
// above a sell's. Tagged with its R multiple; ✓ once price has reached it.
function target(f, d) {
  const long = f.side === 'long', dir = long ? 1 : -1;
  const entry = f.signal !== 'HOLD' ? f.entry : f.since_price;
  const risk = entry != null && f.since_stop != null ? Math.abs(entry - f.since_stop) : 0;
  if (!risk) return [null, ''];
  let t = entry + dir * 2 * risk;
  const p = d?.range?.play, edge = p ? (long ? p.high : p.low) : null;
  if (edge != null) {
    const r = (edge - entry) * dir / risk;
    if (r >= 1 && r < 2) t = edge;
  }
  const rr = ((t - entry) * dir / risk).toFixed(1).replace(/\.0$/, '');
  return [t, `${rr}R${(f.close - t) * dir >= 0 ? ' ✓' : ''}`];
}
function render() {
  if (!last) return;
  const { b, d } = last;
  const f = b.frames.find((x) => x.timeframe === S.tf) || b.frames[0];
  const [dw, dc] = d ? DIR[d.lean] || [d.lean, 'muted'] : [last.dErr ? 'n/a' : '…', 'muted'];
  const head = `<div class="row"><b class="sym">${esc(b.symbol)}</b><span class="pill">${TFN[f.timeframe]}</span><span class="spacer"></span><span class="price">${fnum(f.close ?? d?.spot)}</span></div>
      <div class="row dir"><span class="muted">Market direction</span><span class="spacer"></span><b class="${dc}">${esc(dw)}</b></div>`;
  if (f.error) { $('out').innerHTML = `<div class="card">${head}<div class="empty">No ${TFN[f.timeframe]} data for ${esc(b.symbol)}.</div></div>`; return; }
  const long = f.side === 'long', fresh = f.signal !== 'HOLD';
  const entry = fresh ? f.entry : f.since_price;
  const [tg, tag] = target(f, d);
  const sig = fresh
    ? `<span class="sig big ${long ? 'buy' : 'sell'}">${long ? 'BUY' : 'SELL'}</span><span class="sub">signal on the ${esc(hm(f.bar_time))} bar</span>`
    : `<b class="${long ? 'up' : 'down'}" style="font-size:20px">${long ? 'Buy ▲' : 'Sell ▼'}</b><span class="sub">signal ${f.since_bars} bar${f.since_bars === 1 ? '' : 's'} ago</span>`;
  $('out').innerHTML = `<div class="card">${head}
      <div class="row" style="margin:12px 0 4px;align-items:center">${sig}</div>
      <div class="kv big3">
        <span>Entry</span><span class="v">${fnum(entry)}</span>
        <span>Stop loss</span><span class="v ${long ? 'down' : 'up'}">${fnum(f.stop)}</span>
        <span>Target</span><span class="v ${long ? 'up' : 'down'}">${fnum(tg)}${tag ? ` <span class="muted" style="font-size:11px">${tag}</span>` : ''}</span>
      </div>
      ${f.lagging ? `<div class="box warn">This feed's last bar is from ${esc(new Date(f.bar_time).toLocaleString())}: it is behind.</div>` : ''}
      ${b.proxy ? '<div class="note">XAUUSD read from PAX Gold.</div>' : ''}
      <div class="note">TWS (key ${b.params.key}, ATR ${b.params.atr}) on closed ${TFN[f.timeframe]} bars · stop = TWS line (trails) · target = 2R from entry, or the sentiment range edge if it comes first · ✓ = reached · tested on past data it loses after costs on 5m–1h · ${hm(b.at)}</div>
    </div>`;
}

// ---------------------------------------------------------------- start
(async () => {
  if (HAS_TABS) {
    chrome.tabs.onActivated.addListener(() => follow());
    chrome.tabs.onUpdated.addListener((_id, ch, tab) => { if (tab.active && (ch.url || ch.title || ch.status === 'complete')) follow(); });
    chrome.windows?.onFocusChanged.addListener(() => follow());
    setInterval(follow, 2000);   // symbol or interval changed inside the chart
    document.addEventListener('visibilitychange', () => { if (!document.hidden) follow(); });
  }
  const q = new URLSearchParams(location.search).get('s');   // previews outside Chrome
  if (q) S.symbol = TiyaaSym.normalize(q);
  if (HAS_TABS) await follow();
  showDetected();
  if (!S.symbol) S.symbol = 'NIFTY';
  $('sym').value = S.symbol;
  $('tf').value = S.tf;
  if (!last && !$('out').innerHTML) load();
})();
