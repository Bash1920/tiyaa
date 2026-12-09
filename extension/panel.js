// Tiyaa side panel. Follows the chart in the active tab (unless pinned) and
// shows three views from the local Tiyaa web UI: sentiment with the day's
// levels, F&O, and strategy tests with their summary. There is no trade
// signal: every engine measured so far loses after costs, so direction is
// left to the trader's own chart reading. Read-only throughout.
const BASE = location.protocol === 'chrome-extension:' ? 'http://localhost:5055' : '';
const HAS_TABS = typeof chrome !== 'undefined' && !!chrome.tabs;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dec = (v) => { const a = Math.abs(+v); return !isFinite(a) || a >= 1 || a === 0 ? 2 : a >= 0.01 ? 4 : 6; };
const fnumG = (v, d) => v == null || !isFinite(+v) ? '—' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: d ?? dec(v), maximumFractionDigits: d ?? dec(v) });
const fnum = fnumG;
const fpct = (v, d = 2) => v == null || !isFinite(+v) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}%`;
const fR = (v) => v == null ? '<span class="muted">—</span>' : `<span class="${v > 0 ? 'up' : v < 0 ? 'down' : 'muted'}">${v > 0 ? '+' : ''}${Number(v).toFixed(2)}R</span>`;
const fbig = (v) => { if (v == null || !isFinite(+v)) return '—'; const a = Math.abs(v), s = v < 0 ? '-' : ''; return a >= 1e7 ? `${s}${(a / 1e7).toFixed(2)}Cr` : a >= 1e5 ? `${s}${(a / 1e5).toFixed(2)}L` : a >= 1e3 ? `${s}${(a / 1e3).toFixed(1)}K` : `${s}${Math.round(a)}`; };
const hm = (t) => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const spin = (t) => `<div class="empty"><span class="spin"></span>${esc(t)}</div>`;
const START = `<p>Start both, each in its own terminal:</p>
  <p><code>cd ~/"Tiyaa MCP"/backend && npm start</code></p>
  <p><code>cd ~/"Tiyaa MCP"/webui && venv/bin/python app.py</code></p>`;

const S = { symbol: '', tf: '15m', tab: 'sentiment', pinned: false, detected: null, off: [], bars: 3000, watch: 'NIFTY,BANKNIFTY,BTCUSD,XAUUSD,EURUSD,CRUDEOIL' };
let timer = null, seq = 0;

// ---------------------------------------------------------------- data
async function get(path) {
  let r;
  try { r = await fetch(BASE + path); } catch {
    $('conn').className = 'dot bad';
    throw Object.assign(new Error('Tiyaa web UI not reachable at localhost:5055.'), { offline: true });
  }
  $('conn').className = 'dot ok';
  let d = null; try { d = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(d?.details || d?.error || d?.reason || `HTTP ${r.status}`);
  return d;
}
async function post(path, body) {
  let r;
  try { r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch {
    $('conn').className = 'dot bad';
    throw Object.assign(new Error('Tiyaa web UI not reachable at localhost:5055.'), { offline: true });
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const errHtml = (e) => `<div class="err"><b>${esc(e.message)}</b>${e.offline ? START : ''}</div>`;

// ---------------------------------------------------------------- settings
const store = {
  async load() {
    if (!HAS_TABS) return;
    const v = await chrome.storage.local.get(['tf', 'tab', 'pinned', 'symbol', 'off', 'bars', 'watch']);
    Object.assign(S, Object.fromEntries(Object.entries(v).filter(([, x]) => x != null)));
    if (!['sentiment', 'fno', 'test'].includes(S.tab)) S.tab = 'sentiment';   // the Signal tab is gone
  },
  save() {
    if (HAS_TABS) chrome.storage.local.set({ tf: S.tf, tab: S.tab, pinned: S.pinned, symbol: S.pinned ? S.symbol : '', off: S.off, bars: S.bars, watch: S.watch });
  },
};

// ---------------------------------------------------------------- following the chart
async function activeTab() {
  if (!HAS_TABS) return null;
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t || null;
}
async function detectNow() {
  const t = await activeTab();
  if (!t) return;
  let d = null;
  try { d = await chrome.tabs.sendMessage(t.id, { type: 'tiyaa-detect' }); } catch { /* no content script on this site */ }
  if (!d && t.url) d = TiyaaSym.fromUrlTitle(t.url, t.title);
  onDetected(d, t);
}
function onDetected(d, tab) {
  S.detected = d ? { ...d, tfInfo: TiyaaSym.timeframe(d.tfRaw) } : null;
  let host = ''; try { host = tab?.url ? new URL(tab.url).hostname.replace(/^www\./, '') : ''; } catch { /* */ }
  renderDetected(host);
  if (!d?.symbol || S.pinned) return;
  const tfi = S.detected.tfInfo;
  const changed = d.symbol !== S.symbol || (tfi && tfi.tf !== S.tf);
  if (!changed) return;
  S.symbol = d.symbol;
  if (tfi) S.tf = tfi.tf;
  syncInputs();
  load();
}
function renderDetected(host) {
  const d = S.detected;
  if (S.pinned) { $('detected').innerHTML = `📌 Pinned to <b>${esc(S.symbol)}</b> · not following the chart`; return; }
  if (!d) { $('detected').innerHTML = host ? `No instrument found on ${esc(host)}. Type one above.` : 'Type an instrument above, or open a chart.'; return; }
  const t = d.tfInfo;
  const tf = !t ? '' : t.exact ? ` · ${esc(t.chart)}` : ` · chart ${esc(t.chart)} → using ${esc(t.tf)} (nearest Tiyaa timeframe)`;
  $('detected').innerHTML = `Following ${esc(d.site)}: <b>${esc(d.raw)}</b>${d.raw.toUpperCase() !== d.symbol ? ` → ${esc(d.symbol)}` : ''}${tf}`;
}
if (HAS_TABS) {
  chrome.tabs.onActivated.addListener(() => detectNow());
  chrome.tabs.onUpdated.addListener((_id, ch, tab) => { if (tab.active && (ch.url || ch.title || ch.status === 'complete')) detectNow(); });
  chrome.windows?.onFocusChanged.addListener(() => detectNow());
  chrome.runtime.onMessage.addListener(async (msg, sender) => {
    if (msg?.type !== 'tiyaa-detected') return;
    const t = await activeTab();
    if (t && sender.tab?.id === t.id) onDetected(msg.data, t);
  });
}

// ---------------------------------------------------------------- controls
function syncInputs() {
  $('sym').value = S.symbol;
  if ($('tf')) $('tf').value = S.tf;
  $('pin').classList.toggle('on', S.pinned);
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === S.tab));
  $('open').href = `http://localhost:5055/${S.tab === 'test' ? 'lab' : 'fno'}?s=${encodeURIComponent(S.symbol)}&tf=${S.tf}`;
}
$('f').onsubmit = (e) => {
  e.preventDefault();
  const v = $('sym').value.trim();
  if (!v) return;
  S.symbol = TiyaaSym.normalize(v) || v.toUpperCase();
  // Typing a different symbol than the chart's pins it, so the chart does not take it back.
  if (S.detected?.symbol && S.detected.symbol !== S.symbol) S.pinned = true;
  renderDetected(); syncInputs(); store.save(); load();
};
$('pin').onclick = () => {
  S.pinned = !S.pinned;
  store.save(); syncInputs();
  if (S.pinned) renderDetected(); else detectNow();
};
$('tabs').onclick = (e) => {
  const t = e.target.closest('[data-tab]')?.dataset.tab;
  if (!t || t === S.tab) return;
  S.tab = t; store.save(); syncInputs(); load();
};

function load() {
  clearInterval(timer); timer = null;
  syncInputs();
  if (!S.symbol) { $('out').innerHTML = '<div class="empty">Open a chart on TradingView, Kite, Groww, Binance, Delta or Yahoo, or type an instrument above.</div>'; return; }
  const my = ++seq;
  const view = { sentiment: sentimentView, fno: fnoView, test: testView }[S.tab];
  view(my, true);
  const every = { sentiment: 60_000, fno: 30_000 }[S.tab];
  if (every) timer = setInterval(() => { if (!document.hidden) view(my, false); }, every);
}
const stale = (my) => my !== seq;

// Lean on the toolbar icon for the tab being viewed.
async function badge(d) {
  if (!HAS_TABS || !chrome.action) return;
  const t = await activeTab();
  if (t) chrome.runtime.sendMessage({ type: 'tiyaa-badge', tabId: t.id, data: d }).catch(() => {});
}
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-goto]');
  if (!g) return;
  S.tab = g.dataset.goto; store.save(); syncInputs(); load();
});
// ---------------------------------------------------------------- Sentiment
const LEAN = { bullish: ['Leaning bullish', 'up'], bearish: ['Leaning bearish', 'down'], mixed: ['Mixed', 'warn'] };
const ARROW = { bullish: ['▲', 'up'], bearish: ['▼', 'down'], neutral: ['–', 'muted'], 'n/a': ['·', 'muted'] };
async function sentimentView(my, first) {
  if (first) $('out').innerHTML = spin(`Reading ${S.symbol}: option chain, futures, VIX, intraday and trend…`);
  let d, st, pst;
  try {
    [d, st, pst] = await Promise.all([get(`/sentiment/api/${encodeURIComponent(S.symbol)}`),
      get(`/sentiment/api/${encodeURIComponent(S.symbol)}/stats`).catch(() => null),
      get(`/sentiment/api/${encodeURIComponent(S.symbol)}/plans`).catch(() => null)]);
  } catch (e) { if (!stale(my)) $('out').innerHTML = errHtml(e); return; }
  if (stale(my)) return;
  badge(d);
  const R = d.range, x = R.expected, p = R.play, [lw, lc] = LEAN[d.lean] || [d.lean, ''];
  const sess = d.indian ? { open: 'NSE open', 'pre-open': 'NSE pre-open', closed: 'NSE closed · last session', holiday: 'NSE holiday · last session' }[d.session] || '' : d.mcx ? 'MCX' : '24h market';
  const L = st?.lean;
  const measured = L?.n
    ? `On your record it matched the next hour <b>${L.hits} of ${L.n} times (${L.pct}%)</b>; 50% is a coin flip${L.n < 30 ? ', and under 30 cases is still noise' : ''}.`
    : 'Not measured yet: readings are logged while the market is open and scored an hour later.';
  let bar = '';
  if (x && p) {
    const lo = Math.min(x.low, p.low, d.spot), hi = Math.max(x.high, p.high, d.spot);
    const pos = (v) => ((v - lo) / (hi - lo) * 100).toFixed(2);
    bar = `<div class="bar"><i class="exp" style="left:${pos(x.low)}%;width:${pos(x.high) - pos(x.low)}%"></i>
      <i class="play" style="left:${pos(p.low)}%;width:${pos(p.high) - pos(p.low)}%"></i>
      <i class="px" style="left:${pos(d.spot)}%"></i></div><div class="ends"><span>${fnum(lo)}</span><span>${fnum(hi)}</span></div>
      <div class="sub" style="font-size:10px">blue: expected day range · green: range to trade · white: price</div>`;
  }
  // Plain reading of where price sits, for someone deciding direction on their own chart.
  let room = '';
  if (p) {
    if (/top|above/.test(p.where)) room = `Price is ${esc(p.where)} of the range: little room left to buy into ${esc(p.high_source)} at ${fnum(p.high)}.`;
    else if (/bottom|below/.test(p.where)) room = `Price is ${esc(p.where)} of the range: little room left to sell into ${esc(p.low_source)} at ${fnum(p.low)}.`;
    else room = `Price is mid-range: room both ways, to ${fnum(p.low)} below and ${fnum(p.high)} above.`;
    if (x && (d.spot >= x.high || d.spot <= x.low)) room += ' It is already at the edge of the day\'s expected range.';
  }
  const reads = d.readings.map((r) => {
    const [a, c] = ARROW[r.direction] || ['·', 'muted'];
    const m = st?.readings?.[r.key];
    return `<div class="reading" title="${esc(r.how)}"><span>${esc(r.name)}</span>
      <b class="${c}">${a} ${esc(r.direction)}</b><span class="val">${esc(r.value)}${m?.n ? ` · right next hour ${m.pct}% of ${m.n}` : ''}</span></div>`;
  }).join('');
  $('out').innerHTML = `<div id="health"></div><div class="card">
      <div class="row"><span class="big" style="font-size:24px">${fnum(d.spot)}</span>
        ${R.prev_close ? `<span class="${d.spot >= R.prev_close ? 'up' : 'down'}">${fpct((d.spot / R.prev_close - 1) * 100)}</span>` : ''}
        <span class="spacer"></span><span class="sub">${esc(S.symbol)} · ${esc(sess)}</span></div>
      <h3 style="margin-top:12px">Range to trade</h3>
      ${p ? `<div style="font:700 20px var(--mono)">${fnum(p.low)} – ${fnum(p.high)}</div>
        <div class="sub">${esc(p.low_source)} to ${esc(p.high_source)}</div>
        ${bar}
        <div class="box ${/top|above|bottom|below/.test(p.where) ? 'warn' : 'good'}">${room}</div>` : '<div class="muted">Not enough levels to define one.</div>'}
      <div class="kv">
        ${x ? `<span>Expected day (${esc(x.source)})</span><span class="v">${fnum(x.low)} – ${fnum(x.high)}</span><span></span><span class="v muted">±${x.pct.toFixed(2)}% from ${fnum(x.anchor)}</span>` : ''}
        ${R.walls ? `<span>Put-OI wall (support)</span><span class="v up">${fnum(R.walls.support)}</span><span>Call-OI wall (resistance)</span><span class="v down">${fnum(R.walls.resistance)}</span><span>Max pain</span><span class="v">${fnum(R.walls.max_pain)}</span>` : ''}
        ${R.opening_range ? `<span>Opening range</span><span class="v">${fnum(R.opening_range.low)} – ${fnum(R.opening_range.high)}</span>` : ''}
        ${R.day_low != null ? `<span>Today so far</span><span class="v">${fnum(R.day_low)} – ${fnum(R.day_high)}</span>` : ''}
        ${R.vwap ? `<span>VWAP</span><span class="v">${fnum(R.vwap)}</span>` : ''}
      </div>
      <p class="note">Use these as levels for the direction you read on your chart: targets inside the range, no buying into the call wall or selling into the put wall.
        ${st?.range?.n ? `The day stayed inside the expected range on ${st.range.inside} of ${st.range.n} logged days (${st.range.pct}%).` : 'How often the day stays inside the expected range is measured from your log as days complete.'}</p></div>
    <div class="card" id="trendmap">${spin('Reading the trend on 15m, 1h, 4h, daily and weekly bars…')}</div>
    ${plannerHtml(d, pst)}
    <div class="card">
      <div class="row"><h3 style="margin:0">Lean</h3><span class="spacer"></span><span class="${lc}" style="font-weight:800">${esc(lw)}</span></div>
      <div class="sub">${d.counts.bullish} bullish · ${d.counts.bearish} bearish · ${d.counts.neutral} neutral readings</div>
      <div class="box warn">A <b>count</b> of the readings below, not a forecast. Let your chart decide direction. ${measured}</div>
      <div id="leanrep">${spin('Replaying the lean on past days…')}</div>
      <div style="margin-top:8px">${reads}</div>
      <p class="note">Hover a reading for how it is read. ${d.fno ? '' : 'No F&amp;O data for this instrument, so only price readings. '}Updated ${hm(d.at)}.</p></div>
    <div class="card" id="watch">${spin('Reading your morning watchlist…')}</div>`;
  if (S.side && S.sideFor === S.symbol) planFetch(my);
  trendFetch(my); watchFetch(my); healthFetch(my);
  repFetch(my, d, pst);
}

// ---------------------------------------------------------------- System health
// Shown only when something needs attention: a server down or option chains being missed
// (red), or something stale or left at its default (amber).
async function healthFetch(my) {
  let h;
  try { h = await get('/api/status'); } catch { return; }
  if (stale(my) || !$('health')) return;
  const bad = h.checks.filter((c) => c.level === 'bad'), warn = h.checks.filter((c) => c.level === 'warn');
  if (!bad.length && !warn.length) { $('health').innerHTML = ''; return; }
  const li = (c) => `<li><b>${esc(c.name)}</b>: ${esc(c.detail)}</li>`;
  $('health').innerHTML = `<div class="box ${bad.length ? 'bad' : 'warn'}" style="margin:0 0 10px">
    ${bad.length ? `<b>Tiyaa needs attention</b><ul style="margin:4px 0 0 16px;padding:0">${bad.map(li).join('')}</ul>` : ''}
    ${warn.length ? `<details><summary>${warn.length} thing${warn.length > 1 ? 's' : ''} to check</summary>
      <ul style="margin:4px 0 0 16px;padding:0">${warn.map(li).join('')}</ul></details>` : ''}</div>`;
}

// ---------------------------------------------------------------- Trend map
// What each timeframe has been doing: a description, not a forecast.
const DIR = { up: ['▲ Up', 'up'], down: ['▼ Down', 'down'], sideways: ['– Sideways', 'muted'], 'n/a': ['· n/a', 'muted'] };
const SH = { up: '▲', down: '▼', sideways: '–', 'n/a': '·' };
function trendHtml(t) {
  const fnum = (v) => fnumG(v, t.price < 10 ? 4 : undefined);   // forex needs 4 decimals
  const rows = t.rows.map((r) => {
    const [w, c] = DIR[r.direction] || DIR['n/a'];
    if (!r.range) return `<tr><td>${esc(r.name)}</td><td class="${c}">${w}</td><td colspan="3" class="muted">${esc(r.note || '')}</td></tr>`;
    const h = r.held;
    const pos = r.position == null ? '—' : r.where === 'above' || r.where === 'below' ? `<span class="warn">${esc(r.where)}</span>` : `${Math.round(r.position)}%`;
    return `<tr title="Last completed bar ${new Date(r.bar_time).toLocaleString()} · 20-bar average ${fnum(r.sma20)} · typical range (ATR) ${fnum(r.range.atr)} (${r.range.atr_pct.toFixed(2)}%)">
      <td>${esc(r.name)}</td><td class="${c}"><b>${w}</b>${r.strength != null ? ` <span class="muted">${r.strength > 0 ? '+' : ''}${r.strength.toFixed(1)}</span>` : ''}</td>
      <td class="v">${fnum(r.range.low)} – ${fnum(r.range.high)}</td><td class="v">${pos}</td>
      <td class="v">${h?.n ? `${h.pct}% <span class="muted">of ${h.n}</span>` : '<span class="muted">—</span>'}</td></tr>`;
  }).join('');
  const L = t.levels || {};
  const lv = [L.prev_day && `<span>Previous day (${esc(L.prev_day.date)})</span><span class="v">H ${fnum(L.prev_day.high)} · L ${fnum(L.prev_day.low)} · C ${fnum(L.prev_day.close)}</span>`,
    L.prev_week && `<span>Previous week (to ${esc(L.prev_week.ending)})</span><span class="v">H ${fnum(L.prev_week.high)} · L ${fnum(L.prev_week.low)} · C ${fnum(L.prev_week.close)}</span>`,
    L.opening_range && `<span>Opening range (09:15–09:30)</span><span class="v">${fnum(L.opening_range.low)} – ${fnum(L.opening_range.high)}</span>`].filter(Boolean).join('');
  const s = t.summary;
  return `<div class="row"><h3 style="margin:0">Trend map</h3><span class="spacer"></span><span class="sub">${s.up} up · ${s.down} down · ${s.sideways} sideways</span></div>
    <div class="box ${s.higher === s.intraday && s.higher !== 'mixed' ? 'good' : 'warn'}">${esc(s.text)}</div>
    <table class="tm"><tr><th>Timeframe</th><th>Direction</th><th>Last bar's range</th><th>Price in it</th><th>Held next bar</th></tr>${rows}</table>
    <div class="kv" style="margin-top:6px">${lv}</div>
    <p class="note">Describes what each timeframe has done, not what it will do. <b>Up</b>: close above its 20-bar average, the 20 above the 50, and the 20 rising; <b>Down</b> the mirror; otherwise <b>Sideways</b>. The small number is distance from the 20-bar average in typical ranges (ATR). "Held next bar" is how often this direction was followed by a next bar closing the same way, on this instrument's history: near 50% is a coin flip. Completed bars only. Hover a row for details.</p>`;
}
async function trendFetch(my) {
  try {
    const t = await get(`/sentiment/api/${encodeURIComponent(S.symbol)}/trend`);
    if (!stale(my) && $('trendmap')) $('trendmap').innerHTML = trendHtml(t);
  } catch (e) { if (!stale(my) && $('trendmap')) $('trendmap').innerHTML = `<div class="err">Trend map: ${esc(e.message)}</div>`; }
}
function watchHtml(w) {
  const tfs = ['15m', '1h', '4h', '1d', '1w'];
  const rows = w.items.map((i) => i.error
    ? `<tr><td><a data-sym="${esc(i.symbol)}">${esc(i.symbol)}</a></td><td colspan="6" class="muted">${esc(i.error)}</td></tr>`
    : `<tr><td><a data-sym="${esc(i.symbol)}">${esc(i.symbol)}</a></td>${tfs.map((k) => `<td class="${(DIR[i.dirs[k]] || DIR['n/a'])[1]}" style="text-align:center">${SH[i.dirs[k]] || '·'}</td>`).join('')}
       <td class="v">${fnum(i.price, i.price < 10 ? 4 : undefined)}${i.ref_close ? ` <span class="${i.price >= i.ref_close ? 'up' : 'down'}">${fpct((i.price / i.ref_close - 1) * 100)}</span>` : ''}</td></tr>`).join('');
  return `<div class="row"><h3 style="margin:0">Morning watchlist</h3><span class="spacer"></span><a id="watchedit" class="sub">edit</a></div>
    <table class="tm"><tr><th></th><th>15m</th><th>1h</th><th>4h</th><th>D</th><th>W</th><th>Price · vs prev close</th></tr>${rows}</table>
    <div id="watchform" style="display:none;margin-top:6px"><input id="watchin" value="${esc(S.watch)}" style="width:100%"><div class="sub">Comma-separated, up to 12. Saved in the extension.</div></div>
    <p class="note">▲ up · ▼ down · – sideways, same rules as the trend map. Click a name to open it.</p>`;
}
async function watchFetch(my) {
  try {
    const w = await get(`/sentiment/api/watchlist?symbols=${encodeURIComponent(S.watch)}`);
    if (stale(my) || !$('watch')) return;
    $('watch').innerHTML = watchHtml(w);
    $('watchedit').onclick = () => { const f = $('watchform'); f.style.display = f.style.display === 'none' ? '' : 'none'; $('watchin').focus(); };
    $('watchin').onchange = () => { S.watch = $('watchin').value.toUpperCase().replace(/\s+/g, ''); store.save(); watchFetch(seq); };
    $('watch').querySelectorAll('[data-sym]').forEach((a) => { a.onclick = () => { S.symbol = a.dataset.sym; S.pinned = true; store.save(); syncInputs(); renderDetected(); load(); }; });
  } catch (e) { if (!stale(my) && $('watch')) $('watch').innerHTML = `<div class="err">Watchlist: ${esc(e.message)}</div>`; }
}

// ---------------------------------------------------------------- Trade planner
// The trader picks the direction from the chart; the panel sets entry, stop and
// targets from the day's levels and says whether there is room for the trade.
const VERDICT = { take: ['Take', 'good'], marginal: ['Marginal', 'warn'], skip: ['Skip', 'bad'] };
function plannerHtml(d, pst) {
  const on = (x) => S.side === x && S.sideFor === S.symbol ? ' on' : '';
  return `<div class="card" id="planner">
      <div class="row"><h3 style="margin:0">Plan a trade</h3><span class="spacer"></span><span class="sub">direction from your chart</span></div>
      <div class="line" style="margin-top:8px">
        <button class="side buy${on('buy')}" data-side="buy">▲ Buy</button><button class="side sell${on('sell')}" data-side="sell">▼ Sell</button></div>
      <div id="planout">${S.side && S.sideFor === S.symbol ? spin('Working out the plan…')
        : '<p class="sub" style="margin:4px 0 0">Pick the direction you read on your chart. The panel sets entry, stop loss and targets from the levels above, and says whether there is room for the trade.</p>'}</div>
      ${recordHtml(pst)}
      <div id="callout">${callHtml(d, pst, null)}</div>
    </div>`;
}
function planHtml(p) {
  const [vw, vc] = VERDICT[p.verdict] || [p.verdict, ''];
  const sideW = p.side === 'buy' ? 'Buy' : 'Sell';
  const L = (LEAN[p.lean] || [p.lean || '—'])[0].toLowerCase();
  const agree = { agrees: `The sentiment lean (${L}) agrees with your ${sideW}.`, disagrees: `The sentiment lean (${L}) is against your ${sideW}.`, mixed: 'The sentiment lean is mixed.' }[p.lean_agrees] || '';
  return `<div class="row" style="margin-top:10px"><span class="big ${p.side === 'buy' ? 'up' : 'down'}" style="font-size:22px">${sideW.toUpperCase()}</span>
      <span class="pill ${vc === 'good' ? 'up' : vc === 'bad' ? 'down' : 'warn'}" style="font-size:13px">${esc(vw)}</span></div>
    <div class="box ${vc}">${esc(p.why)}</div>
    <div id="confout">${spin('Checking how similar plans worked out…')}</div>
    <div class="kv">
      <span>Entry (now)</span><span class="v">${fnum(p.entry)}</span>
      <span>Stop loss</span><span class="v down">${fnum(p.stop)}</span>
      <span></span><span class="v muted" style="font-family:inherit;font-weight:400">${esc(p.stop_source)} · risk ${fnum(p.risk)} (${p.risk_pct.toFixed(2)}%)</span>
      ${p.t1 != null ? `<span>Target 1</span><span class="v up">${fnum(p.t1)}</span>
      <span></span><span class="v muted" style="font-family:inherit;font-weight:400">${esc(p.t1_source)} · R:R ${p.rr.toFixed(2)}</span>` : ''}
      ${p.t2 != null ? `<span>Target 2</span><span class="v up">${fnum(p.t2)}</span>
      <span></span><span class="v muted" style="font-family:inherit;font-weight:400">${esc(p.t2_source)} · R:R ${p.rr_t2.toFixed(2)}</span>` : ''}
      <span>R:R after costs</span><span class="v">${p.rr_net.toFixed(2)} <span class="muted">· costs ${p.fee_r.toFixed(2)}R (${p.fee_pct.toFixed(3)}% round trip; set your real costs in the Lab)</span></span>
    </div>
    <p class="note">${esc(agree)} ${p.logged ? 'Logged: it will be scored on the candles that follow (target 1 or stop first).' : p.log_note === 'recent' ? `A ${esc(p.side)} plan for ${esc(S.symbol)} was logged in the last 15 minutes, so this one is not logged again.` : 'Not logged: plans are recorded only while the market is open.'}
      Take = R:R 1.5+ after costs, Marginal = 1 to 1.5, Skip = under 1. Confirmation replays the same rules on past days (years for NIFTY, BANKNIFTY, SENSEX, BTC and gold; 60 days otherwise):
      Go = similar plans beat the win rate this one needs by 2+ standard errors and made money; Weak = beat it by less; Hold = no measurable edge; Avoid = below it.</p>`;
}
const BAND = {
  go: ['GO', 'good'], weak: ['WEAK', 'warn'], hold: ['HOLD', 'warn'], avoid: ['AVOID', 'bad'],
  unproven: ['NOT ENOUGH HISTORY', ''], none: ['NOTHING TO CONFIRM', ''],
};
function confHtml(c, verdict) {
  const clash = (['go', 'weak'].includes(c.band) && verdict === 'skip') || (c.band === 'avoid' && verdict === 'take');
  const clashNote = clash ? `<br><b>The R:R verdict (${esc(verdict)}) and the confirmation disagree.</b> The verdict is a rule of thumb about distance;
    the confirmation is what plans like this actually did, so it is the better guide.` : '';
  const [w, cls] = BAND[c.band] || [c.band, ''];
  const pc = (x) => x == null ? '—' : `${Math.round(x * 100)}%`;
  const pill = cls === 'good' ? 'up' : cls === 'bad' ? 'down' : 'warn';
  const band = c.rr_band ? `R:R ${c.rr_band[0]}${c.rr_band[1] != null ? `–${c.rr_band[1]}` : '+'}` : '';
  const src = [c.n_backtest ? `${c.n_backtest} replayed` : '', c.n_live ? `${c.n_live} of yours` : ''].filter(Boolean).join(', ');
  return `<div class="box ${cls}" style="margin-top:8px">
      <div class="row"><b>Confirmation</b><span class="pill ${pill}" style="font-size:13px">${esc(w)}</span></div>
      <div class="kv" style="margin:6px 0 4px">
        <span>Needs to win</span><span class="v">${pc(c.needed)}</span>
        <span>Similar plans won</span><span class="v ${c.won != null && c.needed != null ? (c.won >= c.needed ? 'up' : 'down') : ''}">${pc(c.won)}</span>
        ${c.avg_r != null ? `<span>Their average</span><span class="v">${fR(c.avg_r)}</span>` : ''}
      </div>
      <span class="muted">${esc(c.why)} Similar = ${esc(S.side)}, ${esc(band)}: ${c.n} plans${src ? ` (${src})` : ''}${c.n ? ` · target ${c.wins}, stop ${c.stops}, closed ${c.closes}` : ''}.${clashNote}</span>
    </div>`;
}
async function confFetch(my, verdict) {
  try {
    const c = await get(`/sentiment/api/${encodeURIComponent(S.symbol)}/confirm?side=${S.side}`);
    if (!stale(my) && $('confout')) $('confout').innerHTML = confHtml(c, verdict);
  } catch (e) { if (!stale(my) && $('confout')) $('confout').innerHTML = `<div class="err">Confirmation: ${esc(e.message)}</div>`; }
}
function recordHtml(pst) {
  const u = pst?.user;
  if (!u?.n) return `<p class="note">No scored plans yet${pst?.pending ? ` (${pst.pending} waiting for the market)` : ''}. Plans opened while the market is open are scored: did target 1 or the stop come first?</p>`;
  const v = pst.by_verdict || {}, vl = (k, w) => v[k]?.n ? `${w} ${fR(v[k].avg_r)} (${v[k].n})` : '';
  return `<p class="note"><b>Your plans on ${esc(S.symbol)}:</b> ${u.n} scored · target first ${u.target} · stop first ${u.stop} · closed at session end ${u.close}
    · average ${fR(u.avg_r)} after costs. ${[vl('take', 'Take'), vl('marginal', 'Marginal'), vl('skip', 'Skip')].filter(Boolean).join(' · ')}${u.n < 30 ? '. Under 30 plans is still noise.' : '.'}</p>`;
}
// The sentiment call is shown only when its record (replayed days, or your live log)
// has 30+ trades and an average profit 2+ standard errors above zero.
function callHtml(d, pst, rep) {
  const live = pst?.sentiment_call || { n: 0, needed: 30 };
  const rc = rep?.call;
  const shown = rep?.shown || live.shown;
  const rec = rep?.shown ? `${rc.n} replayed trades, ${fR(rc.avg_r)} average after costs` : `${live.n} live trades, ${fR(live.avg_r)} average`;
  const c = d.call;
  if (shown && c && c.call !== 'hold' && c.plan) {
    const p = c.plan;
    return `<div class="box good"><b>Sentiment call: ${c.call.toUpperCase()}</b> · entry ${fnum(p.entry)} · stop ${fnum(p.stop)} · target ${fnum(p.t1)}<br>
      <span class="muted">${esc(c.why)} Record: ${rec}.</span></div>`;
  }
  if (shown) return `<p class="note">Sentiment call: hold. ${esc(c?.why || '')} Record: ${rec}.</p>`;
  const r = rc?.n ? `Replayed ${periodText(rep?.period)} it made ${rc.n} trades, ${fR(rc.avg_r)} average after costs, which is not enough to rely on. ` : rep ? 'It made no trades in the replayed days. ' : '';
  return `<p class="note">The sentiment's own Buy/Sell call (lean of 2+ and a Take plan) is hidden. ${r}It is shown only once it has 30+ trades
    with an average profit clearly above zero (2+ standard errors).${live.n ? ` Live so far: ${live.n} trades, ${fR(live.avg_r)}.` : ''}</p>`;
}
// "since Jan 2021 (2,169 days)" when the replay ran on the stored years, else "the last 60 days".
const periodText = (pr) => pr?.long ? `since ${new Date(pr.from).toLocaleDateString([], { month: 'short', year: 'numeric' })} (${pr.days.toLocaleString()} days)` : 'the last 60 days';
const RNAME = { opening_range: 'Opening range', vwap: 'Price vs VWAP', trend_15m: 'Trend, 15 min', trend_1h: 'Trend, 1 hour', trend_1d: 'Trend, daily' };
function researchHtml(r) {
  if (!r?.ideas?.length) return '';
  const rows = r.ideas.map((i) => `<div class="row"><span>${esc(i.name)}</span><span class="v ${i.verdict.startsWith('passes') ? 'up' : 'muted'}">${esc(i.text)}${i.n
    ? ` <span class="muted">(${i.avg_r >= 0 ? '+' : ''}${Number(i.avg_r).toFixed(2)}R over ${i.n} trades since ${esc(i.since)})</span>` : ''}</span></div>`).join('');
  return `<div style="margin-top:8px"><b>Tested on years of history</b> <span class="muted">(re-run daily, last ${esc(r.run_at.slice(0, 10))})</span>${rows}</div>`;
}

function leanRepHtml(rep) {
  const L = rep.lean;
  if (!L?.n) return '<p class="note">Not enough history to replay the lean.</p>';
  const tag = (x) => x.z >= 2 ? 'up' : x.z <= -2 ? 'down' : 'muted';
  const rows = Object.entries(rep.readings).filter(([, x]) => x.n).map(([k, x]) =>
    `<span>${esc(RNAME[k] || k)}</span><span class="v ${tag(x)}">${x.pct}% <span class="muted">of ${x.n}</span></span>`).join('');
  return `<div class="box ${L.z >= 2 ? 'good' : 'warn'}" style="margin-top:8px"><b>Replayed ${periodText(rep.period)}</b> (${rep.moments.toLocaleString()} moments):
      the lean matched the next hour's move <b>${L.pct}%</b> of ${L.n} times. 50% is a coin flip; only readings marked green beat it by 2+ standard errors.
      <div class="kv" style="margin-top:6px">${rows}</div>
      <span class="muted">Price readings only: option-chain readings and India VIX are not replayable yet${rep.chains
        ? `; their history is being saved (${rep.chains.days} trading day${rep.chains.days === 1 ? '' : 's'} so far${rep.chains.first ? `, since ${esc(rep.chains.first)}` : ''}; about 20-30 are needed)` : ''}.</span>${researchHtml(rep.research)}</div>`;
}
async function repFetch(my, d, pst) {
  try {
    const rep = await get(`/sentiment/api/${encodeURIComponent(S.symbol)}/replay`);
    if (stale(my)) return;
    if ($('leanrep')) $('leanrep').innerHTML = leanRepHtml(rep);
    if ($('callout')) $('callout').innerHTML = callHtml(d, pst, rep);
  } catch (e) { if (!stale(my) && $('leanrep')) $('leanrep').innerHTML = `<div class="err">Replay: ${esc(e.message)}</div>`; }
}
async function planFetch(my) {
  const out = $('planout');
  if (!out) return;
  try {
    const p = await get(`/sentiment/api/${encodeURIComponent(S.symbol)}/plan?side=${S.side}`);
    if (!stale(my) && $('planout')) { $('planout').innerHTML = planHtml(p); confFetch(my, p.verdict); }
  } catch (e) { if (!stale(my) && $('planout')) $('planout').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-side]');
  if (!b) return;
  S.side = b.dataset.side; S.sideFor = S.symbol;
  document.querySelectorAll('[data-side]').forEach((x) => x.classList.toggle('on', x.dataset.side === S.side));
  $('planout').innerHTML = spin('Working out the plan…');
  planFetch(seq);
});

// ---------------------------------------------------------------- F&O
async function fnoView(my, first) {
  if (first) $('out').innerHTML = spin(`Loading ${S.symbol} futures and option chain…`);
  let d;
  try { d = await get(`/api/fno/${encodeURIComponent(S.symbol)}?strikes=10`); } catch (e) {
    if (!stale(my)) $('out').innerHTML = `${errHtml(e)}${e.offline ? '' : '<p class="sub" style="margin-top:10px">F&amp;O covers NSE/BSE index and stock derivatives (NIFTY, BANKNIFTY, SENSEX, NSE:RELIANCE…).</p>'}`;
    return;
  }
  if (stale(my)) return;
  if (!d.available) { $('out').innerHTML = `<div class="card"><div class="muted">${esc(d.reason || 'No F&O data for this instrument.')}</div><p class="note">F&amp;O covers NSE/BSE index and stock derivatives.</p></div>`; return; }
  const s = d.summary || {}, b = d.brief || {}, fu = (d.futures || [])[0];
  const lean = { 'put-heavy': ['put writers adding more (read as support)', 'up'], 'call-heavy': ['call writers adding more (read as a ceiling)', 'down'], balanced: ['balanced', 'muted'] }[b.lean] || [b.lean || '—', 'muted'];
  const pcrC = (v) => v == null ? 'muted' : v >= 1.2 ? 'up' : v <= 0.8 ? 'down' : '';
  $('out').innerHTML = `<div class="card">
      <div class="row"><span class="big" style="font-size:24px">${fnum(d.spot)}</span><span class="sub">${esc(d.underlying || d.symbol)} spot</span></div>
      <div class="sub">Expiry ${esc(d.expiry)} · ${d.days_to_expiry != null ? `${Number(d.days_to_expiry).toFixed(1)} days` : ''} · lot ${esc(d.lot ?? '—')}${d.live ? ' · live' : ''}</div>
      <div class="kv">
        <span>PCR near the money</span><span class="v ${pcrC(b.near_pcr)}">${b.near_pcr != null ? b.near_pcr.toFixed(2) : '—'}</span>
        <span>PCR overall</span><span class="v ${pcrC(s.pcr)}">${s.pcr != null ? s.pcr.toFixed(2) : '—'}</span>
        <span>Option writing today</span><span class="v ${lean[1]}" style="font-family:inherit">${esc(lean[0])}</span>
        <span></span><span class="v muted">puts ${fbig(b.near_pe_oi_change)} · calls ${fbig(b.near_ce_oi_change)}</span>
        <span>Put-OI wall (support)</span><span class="v up">${fnum(s.pe_wall?.strike)} <span class="muted">${fbig(s.pe_wall?.oi)}</span></span>
        <span>Call-OI wall (resistance)</span><span class="v down">${fnum(s.ce_wall?.strike)} <span class="muted">${fbig(s.ce_wall?.oi)}</span></span>
        <span>Most puts added</span><span class="v">${fnum(s.pe_most_added?.strike)}</span>
        <span>Most calls added</span><span class="v">${fnum(s.ce_most_added?.strike)}</span>
        <span>Max pain</span><span class="v">${fnum(s.max_pain)}</span>
        <span>ATM straddle</span><span class="v">${fnum(s.atm_straddle)} <span class="muted">±${s.expected_move_pct != null ? s.expected_move_pct.toFixed(2) : '—'}% to expiry</span></span>
        ${s.atm_iv != null ? `<span>ATM IV</span><span class="v">${s.atm_iv.toFixed(1)}%</span>` : ''}
      </div></div>
    ${fu ? `<div class="card"><h3>Futures · ${esc(fu.expiry)}</h3><div class="kv">
        <span>Price</span><span class="v">${fnum(fu.ltp)} <span class="${fu.change_pct >= 0 ? 'up' : 'down'}">${fpct(fu.change_pct)}</span></span>
        <span>Build-up</span><span class="v ${/long build|short cover/.test(fu.buildup || '') ? 'up' : /short build|long unwind/.test(fu.buildup || '') ? 'down' : ''}" style="font-family:inherit">${esc(fu.buildup || '—')}</span>
        <span>Open interest</span><span class="v">${fbig(fu.oi)} <span class="muted">${fpct(fu.oi_change_pct)}</span></span>
        <span>Basis (premium to spot)</span><span class="v">${fnum(fu.basis)} <span class="muted">${fpct(fu.basis_pct)}</span></span>
      </div></div>` : ''}
    <p class="sub">${esc(d.source || '')}${d.oi_change_basis ? ` · OI change vs ${esc(d.oi_change_basis)}` : ''} · ${hm(Date.parse(d.timestamp))}. The full option chain is on the F&amp;O page.</p>`;
}

// ---------------------------------------------------------------- Strategy tests
const VERD = { promising: ['Promising', 'up'], unsure: ['Unproven', 'warn'], coinflip: ['Coin flip', 'warn'], fragile: ['Fails recently', 'down'], loses: ['Loses after costs', 'down'], few: ['Too few trades', 'muted'] };
const DOT = { good: ['●', 'up'], warn: ['▲', 'warn'], bad: ['■', 'down'], info: ['○', 'muted'] };
let strategies = null;
const results = {};
async function testView(my) {
  if (!strategies) {
    $('out').innerHTML = spin('Loading strategies…');
    try { strategies = (await get('/lab/api/strategies')).strategies.filter((s) => !s.error); } catch (e) { if (!stale(my)) $('out').innerHTML = errHtml(e); return; }
    if (stale(my)) return;
  }
  const list = strategies.map((s) => `<label class="chk"><input type="checkbox" data-k="${esc(s.key)}" ${S.off.includes(s.key) ? '' : 'checked'}> ${esc(s.name)}</label>`).join('');
  $('out').innerHTML = `<div class="card"><h3>Test strategies on ${esc(S.symbol)}</h3>${list}
      <div class="line" style="margin-top:10px">
        <select id="tf" title="Timeframe (follows the chart's interval)"><option value="5m">5m</option><option value="15m">15m</option><option value="1h">1h</option><option value="4h">4h</option><option value="1d">1d</option></select>
        <select id="bars" title="History"><option value="1000">1,000 bars</option><option value="3000">3,000 bars</option><option value="10000">10,000 bars</option><option value="20000">20,000 bars</option></select>
        <button class="primary" id="run">Run tests</button></div>
      <p class="note">Same backtester as the Strategy Lab: entry on the next bar's open, costs included, results split into older and recent history, and checked against 300 coin-flip runs.</p></div>
    <div id="res"></div>`;
  $('bars').value = String(S.bars);
  $('tf').value = S.tf;
  $('tf').onchange = () => { S.tf = $('tf').value; store.save(); };
  $('bars').onchange = () => { S.bars = +$('bars').value; store.save(); };
  $('out').querySelectorAll('input[data-k]').forEach((c) => { c.onchange = () => { S.off = [...$('out').querySelectorAll('input[data-k]')].filter((x) => !x.checked).map((x) => x.dataset.k); store.save(); }; });
  $('run').onclick = () => runTests(my);
}
async function runTests(my) {
  const keys = strategies.map((s) => s.key).filter((k) => !S.off.includes(k));
  if (!keys.length) return;
  $('run').disabled = true;
  const res = $('res');
  res.innerHTML = keys.map((k) => `<div class="card" id="t-${esc(k)}">${spin(`Testing ${strategies.find((s) => s.key === k).name}…`)}</div>`).join('');
  for (const k of keys) {
    if (stale(my)) return;
    const box = document.getElementById(`t-${k}`);
    try {
      const d = await post('/lab/api/batch', { strategies: [k], symbols: [S.symbol], timeframe: S.tf, bars: S.bars });
      const x = d.rows[0];
      if (x.error) throw new Error(x.error);
      results[k] = x;
      box.innerHTML = testCard(x);
    } catch (e) { box.innerHTML = `<div class="err">${esc(strategies.find((s) => s.key === k).name)}: ${esc(e.message)}</div>`; }
  }
  if (!stale(my)) $('run').disabled = false;
}
function testCard(x) {
  const a = x.all || {}, f = x.first || {}, r = x.recent || {}, [vt, vc] = VERD[x.verdict?.code] || [x.verdict?.code || '—', ''];
  const n = x.now;
  return `<div class="row"><b>${esc(x.name)}</b><span class="spacer"></span><span class="pill ${vc}" title="${esc(x.verdict?.text || '')}">${esc(vt)}</span></div>
    <div class="kv">
      <span>Per trade, after costs</span><span class="v">${fR(a.avg_net)} <span class="muted">· ${a.n ?? 0} trades</span></span>
      <span>Win rate</span><span class="v">${a.win_pct != null ? a.win_pct.toFixed(0) + '%' : '—'}</span>
      <span>Older / recent</span><span class="v">${fR(f.avg_net)} / ${fR(r.avg_net)}</span>
      <span>Signal on last bar</span><span class="v">${n ? `<span class="${n.side === 'LONG' ? 'up' : 'down'}">${esc(n.side)}</span> <span class="muted">stop ${fnum(n.stop)}</span>` : '<span class="muted">none</span>'}</span>
    </div>
    ${x.summary ? `<div style="margin-top:8px"><a data-sum="${esc(x.strategy)}">Test summary ▾</a></div><div id="s-${esc(x.strategy)}" hidden></div>` : ''}`;
}
function summaryHtml(x) {
  const Sm = x.summary;
  return `<div class="box" style="background:var(--panel2);border:1px solid var(--line)">
    <b>${esc(Sm.headline)}</b>
    ${(Sm.stand || []).map((p) => `<p style="margin:6px 0">${esc(p)}</p>`).join('')}
    ${Sm.progress ? `<p class="sub"><b>Since your last run.</b> ${esc(Sm.progress.text)}</p>` : ''}
    <div class="lab">What the test shows</div>
    <ul class="f">${(Sm.findings || []).map((g) => { const [i, c] = DOT[g.level] || ['·', '']; return `<li><span class="${c}">${i}</span> <b>${esc(g.area)}.</b> ${esc(g.text)}</li>`; }).join('')}</ul>
    <div class="lab">What to try next</div>
    <ol class="s">${(Sm.next_steps || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
    <div style="margin-top:10px"><button class="ghost" data-ai="${esc(x.strategy)}" title="Groq rewords these facts; any number it adds that is not in the test is flagged.">AI write-up</button></div>
    <div class="aiout"></div>
    <p class="note">● strength ▲ watch ■ problem ○ info · 1R is the amount risked on a trade.</p></div>`;
}
document.addEventListener('click', async (e) => {
  const s = e.target.closest('[data-sum]');
  if (s) {
    const k = s.dataset.sum, el = document.getElementById(`s-${k}`);
    if (!el.innerHTML) el.innerHTML = summaryHtml(results[k]);
    el.hidden = !el.hidden;
    s.textContent = el.hidden ? 'Test summary ▾' : 'Test summary ▴';
    return;
  }
  const b = e.target.closest('[data-ai]');
  if (!b) return;
  const x = results[b.dataset.ai], Sm = x.summary, out = b.parentElement.nextElementSibling;
  b.disabled = true;
  out.innerHTML = spin('Writing…');
  try {
    const d = await post('/lab/api/explain', {
      strategy: x.name, instrument: x.symbol, timeframe: S.tf, headline: Sm.headline, where_it_stands: Sm.stand,
      findings: (Sm.findings || []).map((g) => `${g.area} (${g.level}): ${g.text}`), next_steps: Sm.next_steps, progress: Sm.progress?.text || null,
    });
    out.innerHTML = `<div class="ai">${esc(d.text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/^#+\s*(.+)$/gm, '<b>$1</b>').replace(/\n/g, '<br>')}
      <p class="note">${esc(d.model)} · ${d.unverified_numbers.length ? `<span class="warn">numbers not in the test: ${esc(d.unverified_numbers.join(', '))}; trust the facts above</span>` : 'every number checked against the test'}</p></div>`;
  } catch (err) { out.innerHTML = `<div class="err">AI write-up failed: ${esc(err.message)}</div>`; }
  b.disabled = false;
});

// ---------------------------------------------------------------- start
(async () => {
  await store.load();
  const q = new URLSearchParams(location.search).get('s');   // for previews outside Chrome
  if (q) S.symbol = TiyaaSym.normalize(q);
  syncInputs();
  renderDetected();
  if (HAS_TABS) await detectNow();
  if (!S.symbol) S.symbol = 'NIFTY';
  if (!$('out').innerHTML) load();
})();
