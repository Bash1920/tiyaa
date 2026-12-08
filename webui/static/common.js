// Shared helpers for every page.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// GET a backend endpoint through the Flask proxy. Resolves to { ok, status, data }.
async function api(path) {
  try {
    const r = await fetch(`/api/${path}`);
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    return { ok: r.ok, status: r.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: e.message } };
  }
}
const errText = (res) => res.data?.details || res.data?.error || res.data?.reason || `HTTP ${res.status}`;

// Number formatting (Indian grouping; decimals picked from the size of the number).
function decFor(v) {
  const a = Math.abs(+v);
  if (!isFinite(a) || a === 0) return 2;
  if (a >= 1000) return 2; if (a >= 1) return 2; if (a >= 0.01) return 4; return 6;
}
const fnum = (v, d) => v == null || !isFinite(+v) ? '—'
  : Number(v).toLocaleString('en-IN', { minimumFractionDigits: d ?? decFor(v), maximumFractionDigits: d ?? decFor(v) });
const fsg = (v, d) => v == null ? '—' : `${v > 0 ? '+' : ''}${fnum(v, d)}`;
const fpct = (v, d = 2) => v == null || !isFinite(+v) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}%`;
const cls = (v) => v == null ? 'muted' : v > 0 ? 'up' : v < 0 ? 'down' : 'muted';
// Big counts in lakh / crore, as Indian traders read OI.
function fbig(v) {
  if (v == null || !isFinite(+v)) return '—';
  const a = Math.abs(v), s = v < 0 ? '-' : '';
  if (a >= 1e7) return `${s}${(a / 1e7).toFixed(2)}Cr`;
  if (a >= 1e5) return `${s}${(a / 1e5).toFixed(2)}L`;
  if (a >= 1e3) return `${s}${(a / 1e3).toFixed(1)}K`;
  return `${s}${Math.round(a)}`;
}
const fbigs = (v) => v == null ? '—' : `${v > 0 ? '+' : ''}${fbig(v)}`;
const timeHM = (ms) => ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

// IST clock and NSE session by the clock (exchange holidays are not known here).
function istNow() {
  const d = new Date(Date.now() + 5.5 * 3600_000);
  return { day: d.getUTCDay(), mins: d.getUTCHours() * 60 + d.getUTCMinutes(), text: d.toISOString().slice(11, 19) };
}
function marketState() {
  const { day, mins } = istNow();
  if (day === 0 || day === 6) return ['Weekend · NSE closed', 'bad'];
  if (mins >= 9 * 60 && mins < 9 * 60 + 15) return ['NSE pre-open', 'mid'];
  if (mins >= 9 * 60 + 15 && mins < 15 * 60 + 30) return ['NSE open', 'ok'];
  return ['NSE closed', 'bad'];
}
function tickClock() {
  const [t, c] = marketState();
  const m = $('mkt');
  if (m) { m.textContent = t; m.className = `pill ${c}`; }
  const ck = $('clock');
  if (ck) ck.textContent = `${istNow().text} IST`;
}
async function checkFeed() {
  const el = $('feed');
  if (!el) return;
  const r = await api('health');
  const h = r.data || {};
  if (!h.backend_ok) { el.textContent = 'Backend offline'; el.className = 'pill bad'; el.title = h.hint || ''; return; }
  const g = h.groww;
  if (g?.enabled && g.token_ok !== false) { el.textContent = 'Groww live'; el.className = 'pill ok'; el.title = 'NSE/BSE data from your Groww Trade API'; }
  else if (g?.enabled) { el.textContent = 'Groww sign-in failed · Upstox'; el.className = 'pill mid'; el.title = g.last_error || ''; }
  else { el.textContent = 'Upstox (free, delayed)'; el.className = 'pill mid'; el.title = 'Add Groww keys to backend/.env for live data'; }
}
tickClock(); setInterval(tickClock, 1000);
checkFeed(); setInterval(checkFeed, 60_000);

// Run fn every ms while the tab is visible; returns a stop function.
function every(ms, fn) {
  let t = null, stopped = false;
  const loop = async () => {
    if (stopped) return;
    if (!document.hidden) { try { await fn(); } catch (e) { console.error(e); } }
    t = setTimeout(loop, ms);
  };
  t = setTimeout(loop, ms);
  return () => { stopped = true; clearTimeout(t); };
}
const qs = (k) => new URLSearchParams(location.search).get(k);
