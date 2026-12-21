// Price alerts on Delta Exchange India, cross-checked on Binance. Read-only.
const TFS = [['15m', '15m'], ['1h', '1h'], ['4h', '4h'], ['1d', '1D'], ['1w', '1W']];
const ARROW = { up: ['▲', 'up'], down: ['▼', 'down'], sideways: ['–', 'muted'] };
const say = (t, bad) => { $('msg').innerHTML = t ? `<span class="${bad ? 'down' : 'up'}">${esc(t)}</span>` : ''; };
const when = (ms) => { const d = new Date(ms); return `${d.toLocaleDateString([], { day: '2-digit', month: 'short' })} ${timeHM(ms)}`; };
async function call(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function ruleRow(r, feeds) {
  const f = feeds[r.symbol];
  const past = r.direction === 'rises' ? 'above' : 'below';
  const st = !r.active ? (r.fired && !r.repeat ? 'done' : 'paused')
    : r.armed ? 'watching'
    : r.beyond_at_reset && !r.fired ? `price already ${past} it: alerts after price comes back and reaches it again`
    : 'waiting to re-arm';
  return `<div class="row" style="padding:8px 0;border-bottom:1px solid var(--line,#eee);gap:10px;flex-wrap:wrap">
    <b>${esc(r.symbol)}</b><span>${r.direction === 'rises' ? 'rises to' : 'falls to'}${r.label ? ` ${esc(r.label)}` : ''} <b class="mono">${fnum(r.level)}</b></span>
    <span class="pill">${r.auto ? `daily · ${esc(r.level_from || '')}` : r.repeat ? 'every time' : 'once'}</span>
    <span class="note">${esc(st)}${r.fired ? ` · fired ${r.fired}×` : ''}${f?.price != null ? ` · now ${fnum(f.price)}` : ''}${r.note ? ` · ${esc(r.note)}` : ''}</span>
    <span class="spacer"></span>
    <a href="#" class="note" data-tog="${esc(r.id)}">${r.active ? 'Pause' : 'Resume'}</a>
    <a href="#" class="note" data-del="${esc(r.id)}">Delete</a></div>`;
}
function checkHtml(b) {
  if (!b || !b.source) return `<span class="note">no Binance cross-check for this market</span>`;
  if (b.error) return `<span class="note">Binance cross-check failed: ${esc(b.error)}</span>`;
  return b.reached ? `<span class="up">Binance ${esc(b.source)} also reached it (${fnum(b.best)})</span>`
    : `<span class="${b.check ? 'down' : 'muted'}">${b.check ? 'CHECK: ' : ''}Binance ${esc(b.source)} got to ${fnum(b.best)}, ${b.short_pct}% short</span>`;
}
function firedRow(a) {
  const c = a.context;
  const dirs = c ? TFS.map(([k, n]) => { const [s, cl] = ARROW[c.dirs[k]] || ['?', 'muted']; return `<span class="pill">${n} <b class="${cl}">${s}</b></span>`; }).join(' ') : '';
  return `<div style="padding:10px 0;border-bottom:1px solid var(--line,#eee)">
    <div class="row"><b>${esc(a.symbol)}</b><span>${a.direction === 'rises' ? 'rose to' : 'fell to'}${a.label ? ` ${esc(a.label)}` : ''} ${fnum(a.level)}</span>
      <span class="note">Delta traded ${fnum(a.extreme)}, last ${fnum(a.price)}</span>
      <span class="spacer"></span><span class="mono muted">${when(a.at)}</span></div>
    <div class="note">${checkHtml(a.binance)}${a.gap_filled ? ' · some trades were read from 1-minute candles' : ''}${a.note ? ` · ${esc(a.note)}` : ''}</div>
    ${c ? `<div class="row" style="gap:4px;margin-top:6px;flex-wrap:wrap">${dirs}</div><div class="note">${esc(c.summary)}</div>`
      : `<div class="note">${a.context_pending ? '<span class="spin"></span>reading the trend…' : esc(a.context_error ? `No trend map: ${a.context_error}` : '')}</div>`}
  </div>`;
}

async function load() {
  let j; try { j = await call('GET', '/alerts/api?limit=50'); } catch { return; }
  const s = j.status, feeds = s.feeds || {};
  const down = Object.entries(feeds).filter(([, f]) => f.stale || f.error);
  $('watch').textContent = !s.running ? 'watcher off' : down.length ? `Delta feed problem: ${down.map(([k]) => k).join(', ')}` : s.active ? `watching ${s.active} · every ${s.poll_s}s` : 'no active alerts';
  $('watch').className = `pill ${!s.running || down.length ? 'down' : 'up'}`;
  $('feeds').textContent = Object.entries(feeds).map(([k, f]) => `${k} ${fnum(f.price)} (${f.age_s ?? '—'} s ago)`).join(' · ');
  $('rules').innerHTML = j.rules.length ? j.rules.slice().reverse().map((r) => ruleRow(r, feeds)).join('') : '<div class="empty">No alerts set.</div>';
  $('fired').innerHTML = j.fired.length ? j.fired.map(firedRow).join('') : '<div class="empty">None yet.</div>';
}
async function showNow() {
  const sym = $('sym').value.trim().toUpperCase();
  if (!sym) { $('now').textContent = ''; return; }
  try { const j = await call('GET', `/alerts/api/price/${encodeURIComponent(sym)}`); $('now').textContent = `${sym} on Delta now: ${fnum(j.price)}`; }
  catch { $('now').textContent = `${sym}: no Delta price`; }
}

$('add').onclick = async () => {
  say('');
  try {
    await call('POST', '/alerts/api/rules', { symbol: $('sym').value, direction: $('dir').value, level: $('level').value, repeat: $('rep').value === '1', note: $('note').value });
    say('Alert set.'); $('level').value = ''; $('note').value = ''; load();
  } catch (e) { say(e.message, true); }
};
$('daily').onclick = async () => {
  say('');
  try {
    const j = await call('POST', '/alerts/api/daily', { symbols: [$('sym').value] });
    const err = Object.values(j.errors || {})[0];
    say(err ? err : j.made.length ? `Daily high and low alerts set for ${$('sym').value.toUpperCase()}.` : 'Those daily alerts already exist.', !!err);
    load();
  } catch (e) { say(e.message, true); }
};
$('rules').onclick = async (e) => {
  const t = e.target.closest('a'); if (!t) return; e.preventDefault();
  if (t.dataset.del) { await call('DELETE', `/alerts/api/rules/${t.dataset.del}`); load(); }
  if (t.dataset.tog) { await call('POST', `/alerts/api/rules/${t.dataset.tog}/toggle`); load(); }
};
$('ntest').onclick = async (e) => { e.preventDefault(); const j = await call('POST', '/alerts/api/notify-test').catch((x) => ({ ok: false, error: x.message })); say(j.ok ? 'Test notification sent: check the top right of your screen.' : `Could not notify: ${j.error || 'osascript failed'}`, !j.ok); };
$('clear').onclick = async (e) => { e.preventDefault(); if (confirm('Clear the list of received alerts?')) { await call('POST', '/alerts/api/fired/clear'); load(); } };
$('sym').onchange = showNow;

(async () => {
  try { const p = await call('GET', '/alerts/api/products'); $('syms').innerHTML = p.items.map((x) => `<option value="${esc(x.symbol)}">${esc(x.name)}</option>`).join(''); } catch { /* typed symbols still work */ }
  showNow(); load();
  setInterval(() => { if (!document.hidden) load(); }, 5000);
})();
