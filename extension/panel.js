// Tiyaa side panel. Follows the chart in the active tab (unless pinned) and
// shows four views from the local Tiyaa web UI: engine signal, sentiment and
// range, F&O, and strategy tests with their summary. Read-only throughout.
const BASE = location.protocol === 'chrome-extension:' ? 'http://localhost:5055' : '';
const HAS_TABS = typeof chrome !== 'undefined' && !!chrome.tabs;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dec = (v) => { const a = Math.abs(+v); return !isFinite(a) || a >= 1 || a === 0 ? 2 : a >= 0.01 ? 4 : 6; };
const fnum = (v, d) => v == null || !isFinite(+v) ? '—' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: d ?? dec(v), maximumFractionDigits: d ?? dec(v) });
const fpct = (v, d = 2) => v == null || !isFinite(+v) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}%`;
const fR = (v) => v == null ? '<span class="muted">—</span>' : `<span class="${v > 0 ? 'up' : v < 0 ? 'down' : 'muted'}">${v > 0 ? '+' : ''}${Number(v).toFixed(2)}R</span>`;
const fbig = (v) => { if (v == null || !isFinite(+v)) return '—'; const a = Math.abs(v), s = v < 0 ? '-' : ''; return a >= 1e7 ? `${s}${(a / 1e7).toFixed(2)}Cr` : a >= 1e5 ? `${s}${(a / 1e5).toFixed(2)}L` : a >= 1e3 ? `${s}${(a / 1e3).toFixed(1)}K` : `${s}${Math.round(a)}`; };
const hm = (t) => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const spin = (t) => `<div class="empty"><span class="spin"></span>${esc(t)}</div>`;
const START = `<p>Start both, each in its own terminal:</p>
  <p><code>cd ~/adirah-replica/backend && TIYAA_EXITS=legacy npm start</code></p>
  <p><code>cd ~/adirah-replica/webui && venv/bin/python app.py</code></p>`;

const S = { symbol: '', tf: '15m', engine: 'smc', tab: 'signal', pinned: false, detected: null, off: [], bars: 3000 };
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
    const v = await chrome.storage.local.get(['tf', 'engine', 'tab', 'pinned', 'symbol', 'off', 'bars']);
    Object.assign(S, Object.fromEntries(Object.entries(v).filter(([, x]) => x != null)));
  },
  save() {
    if (HAS_TABS) chrome.storage.local.set({ tf: S.tf, engine: S.engine, tab: S.tab, pinned: S.pinned, symbol: S.pinned ? S.symbol : '', off: S.off, bars: S.bars });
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
  $('sym').value = S.symbol; $('tf').value = S.tf; $('engine').value = S.engine;
  $('pin').classList.toggle('on', S.pinned);
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === S.tab));
  $('open').href = `http://localhost:5055/${S.tab === 'sentiment' ? 'sentiment' : S.tab === 'fno' ? 'fno' : 'analyze'}?s=${encodeURIComponent(S.symbol)}&tf=${S.tf}`;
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
$('tf').onchange = () => { S.tf = $('tf').value; store.save(); syncInputs(); load(); };
$('engine').onchange = () => { S.engine = $('engine').value; store.save(); load(); };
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
  const view = { signal: signalView, sentiment: sentimentView, fno: fnoView, test: testView }[S.tab];
  view(my, true);
  const every = { signal: 60_000, sentiment: 60_000, fno: 30_000 }[S.tab];
  if (every) timer = setInterval(() => { if (!document.hidden) view(my, false); }, every);
}
const stale = (my) => my !== seq;

// ---------------------------------------------------------------- Signal
const TFN = { '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' };
async function signalView(my, first) {
  // Signal and sentiment load side by side; each fills its own box when ready.
  if (first) {
    $('out').innerHTML = `<div id="sentbox" class="card">${spin(`Reading ${S.symbol} sentiment…`)}</div>
      <div id="agree"></div><div id="sigbox">${spin(`Running the ${S.engine.toUpperCase()} engine on ${S.symbol}, 5m to 1d…`)}</div>`;
  }
  let sig = null, sent = null;
  const pSig = get(`/api/signal-board/${encodeURIComponent(S.symbol)}?engine=${S.engine}`)
    .then((d) => { sig = d; if (!stale(my)) { $('sigbox').innerHTML = signalHtml(d); agree(sig, sent); } })
    .catch((e) => { if (!stale(my)) $('sigbox').innerHTML = errHtml(e); });
  const pSent = get(`/sentiment/api/${encodeURIComponent(S.symbol)}`)
    .then((d) => { sent = d; badge(d); if (!stale(my)) { $('sentbox').innerHTML = sentimentMini(d); agree(sig, sent); } })
    .catch((e) => { if (!stale(my)) $('sentbox').innerHTML = `<div class="muted">Sentiment unavailable: ${esc(e.message)}</div>`; });
  await Promise.all([pSig, pSent]);
}

// The compact sentiment card at the top of the Signal tab.
function sentimentMini(d) {
  const R = d.range, x = R.expected, p = R.play, [lw, lc] = LEAN[d.lean] || [d.lean, ''];
  let bar = '';
  if (x && p) {
    const lo = Math.min(x.low, p.low, d.spot), hi = Math.max(x.high, p.high, d.spot);
    const pos = (v) => ((v - lo) / (hi - lo) * 100).toFixed(2);
    bar = `<div class="bar"><i class="exp" style="left:${pos(x.low)}%;width:${pos(x.high) - pos(x.low)}%"></i>
      <i class="play" style="left:${pos(p.low)}%;width:${pos(p.high) - pos(p.low)}%"></i>
      <i class="px" style="left:${pos(d.spot)}%"></i></div>`;
  }
  return `<div class="row"><h3 style="margin:0">Sentiment</h3><span class="spacer"></span><a data-goto="sentiment" style="font-size:11px">all readings →</a></div>
    <div class="row" style="margin-top:4px"><span class="${lc}" style="font-size:20px;font-weight:800">${esc(lw)}</span>
      <span class="sub">${d.counts.bullish}▲ ${d.counts.bearish}▼ ${d.counts.neutral}– readings</span></div>
    ${p ? `<div class="kv" style="margin-top:6px">
      <span>Range to trade</span><span class="v">${fnum(p.low)} – ${fnum(p.high)}</span>
      <span>Price ${fnum(d.spot)}</span><span class="v" style="font-family:inherit">${esc(p.where)}</span>
      ${x ? `<span>Expected day (${esc(x.source)})</span><span class="v">${fnum(x.low)} – ${fnum(x.high)}</span>` : ''}
    </div>${bar}` : ''}
    <p class="note">A count of readings, not a forecast. ${esc(p ? `${p.low_source} to ${p.high_source}.` : '')}</p>`;
}

// Signal next to sentiment, said plainly. Deliberately no combined score.
function agree(sig, sent) {
  const el = $('agree');
  if (!el || !sig || !sent) return;
  const f = sig.frames.find((x) => x.timeframe === S.tf);
  if (!f || f.error) { el.innerHTML = ''; return; }
  const p = sent.range.play, lean = sent.lean, side = f.signal;
  const lines = [];
  const L = (LEAN[lean] || [lean])[0].toLowerCase();
  if (side === 'HOLD') lines.push(['muted', `No trade signal on ${f.timeframe}; sentiment ${L}.`]);
  else {
    const want = side === 'BUY' ? 'bullish' : 'bearish';
    if (lean === want) lines.push(['good', `${side} signal and sentiment ${L}: they agree.`]);
    else if (lean === 'mixed') lines.push(['warn', `${side} signal, but sentiment is mixed: no support from the readings either way.`]);
    else lines.push(['bad', `${side} signal, but sentiment is ${L}: they disagree.`]);
    if (p) {
      if (side === 'BUY' && /top|above/.test(p.where)) lines.push(['warn', `Buying with price ${p.where} of the range to trade, close to ${p.high_source} at ${fnum(p.high)}.`]);
      if (side === 'SELL' && /bottom|below/.test(p.where)) lines.push(['warn', `Selling with price ${p.where} of the range to trade, close to ${p.low_source} at ${fnum(p.low)}.`]);
      if (side === 'BUY' && f.target > p.high) lines.push(['warn', `Target ${fnum(f.target)} is beyond the top of the range to trade (${fnum(p.high)}).`]);
      if (side === 'SELL' && f.target < p.low) lines.push(['warn', `Target ${fnum(f.target)} is beyond the bottom of the range to trade (${fnum(p.low)}).`]);
    }
  }
  el.innerHTML = `<div class="card" style="padding:10px 14px">${lines.map(([c, t]) => `<div class="box ${c === 'muted' ? '' : c}" style="margin:4px 0">${esc(t)}</div>`).join('')}
    <p class="note" style="margin-top:6px">Signal on ${esc(f.timeframe)} beside the day's sentiment. Neither is a forecast; they are shown side by side, not combined.</p></div>`;
}

function signalHtml(d) {
  const f = d.frames.find((x) => x.timeframe === S.tf) || d.frames[0];
  let main;
  if (f.error) main = `<div class="card"><div class="err">${esc(S.tf)}: ${esc(f.error)}</div></div>`;
  else {
    const m = f.measured || {};
    const net = m.timeframe_net_r, oos = m.timeframe_oos_r, inst = m.instrument_net_r;
    const trade = f.signal === 'BUY' || f.signal === 'SELL';
    const conf = net == null ? '' : net < 0
      ? `<div class="box bad">This engine has <b>lost</b> on ${esc(f.timeframe)} when measured: ${fR(net)} per trade after costs${oos != null ? `, ${fR(oos)} on held-out data` : ''}. Treat the signal as a description, not an edge.</div>`
      : `<div class="box good">Measured on ${esc(f.timeframe)}: ${fR(net)} per trade after costs${oos != null ? `, ${fR(oos)} on held-out data` : ''}.</div>`;
    const chk = f.checklist ? `<div class="box ${f.checklist.verdict === 'ok' ? 'good' : f.checklist.verdict === 'no' ? 'bad' : 'warn'}"><b>Checklist:</b> ${esc(f.checklist.headline)}${f.checklist.fee_r != null ? ` <span class="muted">· costs ${Number(f.checklist.fee_r).toFixed(2)}R</span>` : ''}</div>` : '';
    main = `<div class="card">
      <div class="row"><span class="big ${esc(f.signal)}">${esc(f.signal)}</span>
        <span class="sub">${esc(S.symbol)} · ${esc(f.timeframe)}</span><span class="spacer"></span>
        <span class="pill engine">${esc(String(d.engine).toUpperCase())}</span></div>
      <p class="reason">${esc(f.reason || '')}</p>
      <div class="kv">
        <span>Last price</span><span class="v">${fnum(f.last_close)}</span>
        ${trade || f.stop != null ? `<span>Entry</span><span class="v">${fnum(f.entry)}</span>
        <span>Target</span><span class="v up">${fnum(f.target)}</span>
        <span>Stop loss</span><span class="v down">${fnum(f.stop)}</span>
        <span>Risk : reward</span><span class="v ${f.rr_below_1 ? 'warn' : ''}">${f.rr != null ? Number(f.rr).toFixed(2) : '—'}</span>` : ''}
        ${f.valid_until ? `<span>Valid until</span><span class="v">${hm(f.valid_until)}${f.bars_left != null ? ` · ${f.bars_left} bars` : ''}</span>` : ''}
        ${f.bias ? `<span>Higher-timeframe bias</span><span class="v">${esc(f.bias)}${f.htf ? ` (${esc(f.htf)})` : ''}</span>` : ''}
        ${inst != null ? `<span>On this instrument</span><span class="v">${fR(inst)}${m.instrument_win_pct != null ? ` · ${Number(m.instrument_win_pct).toFixed(0)}% wins` : ''}</span>` : ''}
      </div>
      ${chk}${conf}
      <div class="note">${esc(f.source || '')} · candle ${hm(f.last_time)} · updated ${hm(Date.parse(d.timestamp))}</div></div>`;
  }
  const rows = d.frames.map((x) => x.error
    ? `<tr><td>${esc(TFN[x.timeframe])}</td><td colspan="4" class="muted">${esc(x.error)}</td></tr>`
    : `<tr class="click ${x.timeframe === S.tf ? 'cur' : ''}" data-tf="${esc(x.timeframe)}"><td>${esc(TFN[x.timeframe])}</td>
        <td class="${esc(x.signal)}"><b>${esc(x.signal)}</b></td>
        <td class="n">${x.signal === 'HOLD' ? '—' : fnum(x.entry)}</td>
        <td class="n">${x.rr != null && x.signal !== 'HOLD' ? Number(x.rr).toFixed(1) : '—'}</td>
        <td class="n">${fR(x.measured?.timeframe_net_r)}</td></tr>`).join('');
  return `${main}<div class="card"><h3>All timeframes</h3>
    <table><thead><tr><th>TF</th><th>Signal</th><th class="n">Entry</th><th class="n">R:R</th><th class="n" title="This engine's measured result per trade on that timeframe, after costs">Measured</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="note">Each timeframe stands on its own; there is no combined score. "Measured" is the engine's average result per trade after costs on that timeframe. Tap a row to switch.</p></div>`;
}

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
document.addEventListener('click', (e) => {
  const r = e.target.closest('tr[data-tf]');
  if (!r) return;
  S.tf = r.dataset.tf; store.save(); syncInputs(); load();
});

// ---------------------------------------------------------------- Sentiment
const LEAN = { bullish: ['Leaning bullish', 'up'], bearish: ['Leaning bearish', 'down'], mixed: ['Mixed', 'warn'] };
const ARROW = { bullish: ['▲', 'up'], bearish: ['▼', 'down'], neutral: ['–', 'muted'], 'n/a': ['·', 'muted'] };
async function sentimentView(my, first) {
  if (first) $('out').innerHTML = spin(`Reading ${S.symbol}: option chain, futures, VIX, intraday and trend…`);
  let d, st;
  try {
    [d, st] = await Promise.all([get(`/sentiment/api/${encodeURIComponent(S.symbol)}`), get(`/sentiment/api/${encodeURIComponent(S.symbol)}/stats`).catch(() => null)]);
  } catch (e) { if (!stale(my)) $('out').innerHTML = errHtml(e); return; }
  if (stale(my)) return;
  const R = d.range, x = R.expected, p = R.play, [lw, lc] = LEAN[d.lean] || [d.lean, ''];
  const sess = d.indian ? { open: 'NSE open', 'pre-open': 'NSE pre-open', closed: 'NSE closed · last session' }[d.session] || '' : d.mcx ? 'MCX' : '24h market';
  const L = st?.lean;
  const measured = L?.n
    ? `On your record the lean matched the next hour <b>${L.hits} of ${L.n} times (${L.pct}%)</b>; 50% is a coin flip${L.n < 30 ? ', and under 30 cases is still noise' : ''}.`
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
  const reads = d.readings.map((r) => {
    const [a, c] = ARROW[r.direction] || ['·', 'muted'];
    const m = st?.readings?.[r.key];
    return `<div class="reading" title="${esc(r.how)}"><span>${esc(r.name)}</span>
      <b class="${c}">${a} ${esc(r.direction)}</b><span class="val">${esc(r.value)}${m?.n ? ` · right next hour ${m.pct}% of ${m.n}` : ''}</span></div>`;
  }).join('');
  $('out').innerHTML = `<div class="card">
      <div class="row"><span class="big ${lc}" style="font-size:24px">${esc(lw)}</span><span class="spacer"></span><span class="sub">${esc(sess)}</span></div>
      <div class="sub">${d.counts.bullish} bullish · ${d.counts.bearish} bearish · ${d.counts.neutral} neutral readings · ${esc(S.symbol)} ${fnum(d.spot)}${R.prev_close ? ` <span class="${d.spot >= R.prev_close ? 'up' : 'down'}">${fpct((d.spot / R.prev_close - 1) * 100)}</span>` : ''}</div>
      <div class="box warn">The lean is a <b>count</b> of the readings below, not a forecast. ${measured}</div></div>
    <div class="card"><h3>Range to trade</h3>
      ${p ? `<div style="font:700 20px var(--mono)">${fnum(p.low)} – ${fnum(p.high)}</div>
        <div class="sub">${esc(p.low_source)} to ${esc(p.high_source)} · price <b>${esc(p.where)}</b></div>` : '<div class="muted">Not enough levels to define one.</div>'}
      ${bar}
      <div class="kv">
        ${x ? `<span>Expected day (${esc(x.source)})</span><span class="v">${fnum(x.low)} – ${fnum(x.high)}</span><span></span><span class="v muted">±${x.pct.toFixed(2)}% from ${fnum(x.anchor)}</span>` : ''}
        ${R.walls ? `<span>Put-OI wall</span><span class="v up">${fnum(R.walls.support)}</span><span>Call-OI wall</span><span class="v down">${fnum(R.walls.resistance)}</span><span>Max pain</span><span class="v">${fnum(R.walls.max_pain)}</span>` : ''}
        ${R.opening_range ? `<span>Opening range</span><span class="v">${fnum(R.opening_range.low)} – ${fnum(R.opening_range.high)}</span>` : ''}
        ${R.day_low != null ? `<span>Today so far</span><span class="v">${fnum(R.day_low)} – ${fnum(R.day_high)}</span>` : ''}
        ${R.vwap ? `<span>VWAP</span><span class="v">${fnum(R.vwap)}</span>` : ''}
      </div>
      <p class="note">${st?.range?.n ? `The day stayed inside the expected range on ${st.range.inside} of ${st.range.n} logged days (${st.range.pct}%).` : 'How often the day stays inside the expected range is measured from your log as days complete.'}</p></div>
    <div class="card"><h3>Readings</h3>${reads}
      <p class="note">Hover a reading for how it is read. ${d.fno ? '' : 'No F&amp;O data for this instrument, so only price readings. '}Updated ${hm(d.at)}.</p></div>`;
}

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
  $('out').innerHTML = `<div class="card"><h3>Test strategies on ${esc(S.symbol)} · ${esc(S.tf)}</h3>${list}
      <div class="line" style="margin-top:10px">
        <select id="bars" title="History"><option value="1000">1,000 bars</option><option value="3000">3,000 bars</option><option value="10000">10,000 bars</option><option value="20000">20,000 bars</option></select>
        <button class="primary" id="run">Run tests</button></div>
      <p class="note">Same backtester as the Strategy Lab: entry on the next bar's open, costs included, results split into older and recent history, and checked against 300 coin-flip runs.</p></div>
    <div id="res"></div>`;
  $('bars').value = String(S.bars);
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
