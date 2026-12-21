// Strategy Builder: rules -> strategy, Python upload, Pine conversion, six-market tests.
let V = null;
const VERD = { passes: ['passes', 'up'], fails: ['fails', 'down'], few: ['too few', 'muted'] };

async function post(url, body, method = 'POST') {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Tiyaa': '1' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !('saved' in j) && !j.problems) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const getj = async (u) => (await fetch(u)).json();

// ---------------------------------------------------------------- tabs
function show(tab) {
  document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.classList.toggle('ghost', b.dataset.tab !== tab));
  ['build', 'upload', 'pine', 'mine'].forEach((t) => { $(`tab-${t}`).hidden = t !== tab; });
  if (tab === 'mine') loadMine();
}
document.querySelectorAll('#tabs [data-tab]').forEach((b) => { b.onclick = () => show(b.dataset.tab); });

// ---------------------------------------------------------------- rule rows
function operandOptions(sel) {
  const opts = [...V.price, ...V.with_n, ...V.plain, 'num'];
  return opts.map((k) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${esc(V.labels[k])}</option>`).join('');
}
function ruleRow(c = {}) {
  const trend = 'trend' in c;
  const L = c.left || { k: 'close' }, R = c.right || { k: 'ema', n: 20 };
  const d = document.createElement('div');
  d.className = 'row rule';
  d.style.cssText = 'gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px';
  d.innerHTML = `<select class="r-kind"><option value="cmp" ${trend ? '' : 'selected'}>compare</option><option value="trend" ${trend ? 'selected' : ''}>daily trend is</option></select>
    <span class="r-cmp" ${trend ? 'hidden' : ''}>
      <select class="r-lk">${operandOptions(L.k)}</select><input class="r-ln" type="number" style="width:64px" value="${L.n ?? L.v ?? 20}">
      <select class="r-op">${V.ops.map((o) => `<option value="${o}" ${o === c.op ? 'selected' : ''}>${o.replace('_', ' ')}</option>`).join('')}</select>
      <select class="r-rk">${operandOptions(R.k)}</select><input class="r-rn" type="number" style="width:64px" value="${R.n ?? R.v ?? 20}">
    </span>
    <span class="r-trend" ${trend ? '' : 'hidden'}><select class="r-dir"><option value="up" ${c.trend === 'up' ? 'selected' : ''}>up</option><option value="down" ${c.trend === 'down' ? 'selected' : ''}>down</option></select>
      <span class="note">(close above SMA20 above SMA50, SMA20 rising; mirror for down)</span></span>
    <a href="#" class="r-del note">remove</a>`;
  const sync = () => {
    const t = d.querySelector('.r-kind').value === 'trend';
    d.querySelector('.r-cmp').hidden = t; d.querySelector('.r-trend').hidden = !t;
    for (const [s, n] of [['.r-lk', '.r-ln'], ['.r-rk', '.r-rn']]) {
      const k = d.querySelector(s).value;
      d.querySelector(n).hidden = !(V.with_n.includes(k) || k === 'num');
      d.querySelector(n).placeholder = k === 'num' ? 'value' : 'length';
    }
    preview();
  };
  d.addEventListener('change', sync);
  d.addEventListener('input', preview);
  d.querySelector('.r-del').onclick = (e) => { e.preventDefault(); d.remove(); preview(); };
  setTimeout(sync);
  return d;
}
function operand(k, n) { return V.with_n.includes(k) ? { k, n: +n } : k === 'num' ? { k, v: +n } : { k }; }
function rulesOf(side) {
  return [...$(`b-${side}`).querySelectorAll('.rule')].map((d) => d.querySelector('.r-kind').value === 'trend'
    ? { trend: d.querySelector('.r-dir').value }
    : { left: operand(d.querySelector('.r-lk').value, d.querySelector('.r-ln').value), op: d.querySelector('.r-op').value,
      right: operand(d.querySelector('.r-rk').value, d.querySelector('.r-rn').value) });
}
function spec() {
  return {
    name: $('b-name').value, description: $('b-desc').value, timeframe: $('b-tf').value,
    long: { on: $('b-long-on').checked, all: rulesOf('long') }, short: { on: $('b-short-on').checked, all: rulesOf('short') },
    hours: $('b-hours-on').checked ? { from: $('b-from').value, to: $('b-to').value } : null,
    weekdays_only: $('b-wd').checked, one_per_day: $('b-one').checked,
    stop: { type: $('b-stop-type').value, value: $('b-stop').value }, target: { type: $('b-tgt-type').value, value: $('b-tgt').value },
    max_bars: $('b-maxbars').value, flat_daily: $('b-flat').checked,
  };
}
let pvTimer;
function preview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    try { const j = await post('/builder/api/preview', { spec: { ...spec(), name: $('b-name').value || 'preview' } }); $('b-preview').innerHTML = `<b>In words:</b> ${esc(j.description)}`; }
    catch (e) { $('b-preview').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
  }, 250);
}
function loadSpec(s) {
  $('b-name').value = s.name; $('b-desc').value = s.description || ''; $('b-tf').value = s.timeframe;
  for (const side of ['long', 'short']) {
    $(`b-${side}-on`).checked = s[side].on; $(`b-${side}`).innerHTML = '';
    s[side].all.forEach((c) => $(`b-${side}`).appendChild(ruleRow(c)));
  }
  $('b-hours-on').checked = !!s.hours; if (s.hours) { $('b-from').value = s.hours.from; $('b-to').value = s.hours.to; }
  $('b-wd').checked = s.weekdays_only; $('b-one').checked = s.one_per_day;
  $('b-stop-type').value = s.stop.type; $('b-stop').value = s.stop.value;
  $('b-tgt-type').value = s.target.type; $('b-tgt').value = s.target.value || 2;
  $('b-maxbars').value = s.max_bars; $('b-flat').checked = s.flat_daily;
  show('build'); preview();
}
document.querySelectorAll('[data-add]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); $(`b-${a.dataset.add}`).appendChild(ruleRow()); $(`b-${a.dataset.add}-on`).checked = true; preview(); }; });
['b-name', 'b-tf', 'b-long-on', 'b-short-on', 'b-hours-on', 'b-from', 'b-to', 'b-wd', 'b-one', 'b-stop-type', 'b-stop', 'b-tgt-type', 'b-tgt', 'b-maxbars', 'b-flat']
  .forEach((id) => { $(id).addEventListener('input', preview); $(id).addEventListener('change', preview); });
$('b-save').onclick = async () => {
  $('b-msg').textContent = 'saving…';
  try {
    const j = await post('/builder/api/save', { spec: spec() });
    $('b-msg').innerHTML = `<span class="up">Saved as ${esc(j.key)}.</span> <a href="#" data-test="${esc(j.key)}">Test it on the six markets</a>`;
  } catch (e) { $('b-msg').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
};

// ---------------------------------------------------------------- upload / pine
function readFile(input, target) {
  input.onchange = () => { const f = input.files[0]; if (!f) return; f.text().then((t) => { $(target).value = t; }); };
}
readFile($('u-file'), 'u-src'); readFile($('p-file'), 'p-src');
function checkHtml(j) {
  const probs = (j.problems || []).map((p) => `<div class="down">✗ ${esc(p)}</div>`).join('');
  const warns = (j.warnings || []).map((w) => `<div class="note">• ${esc(w)}</div>`).join('');
  const ok = j.saved ? `<div class="up">✓ Saved as <b>${esc(j.key)}</b>: ${j.signals ?? '?'} signals on the last 3000 BTC bars (${j.longs ?? 0} buy, ${j.shorts ?? 0} sell), no look-ahead found.
    <a href="#" data-test="${esc(j.key)}">Test it on the six markets</a></div>` : '';
  return ok + probs + warns + (j.ignored?.length ? `<div class="note">Ignored (plots, colours, alerts): lines ${j.ignored.join(', ')}</div>` : '');
}
$('u-save').onclick = async () => {
  $('u-out').innerHTML = '<span class="note">checking in a separate process…</span>';
  try { $('u-out').innerHTML = checkHtml(await post('/builder/api/upload', { source: $('u-src').value, name: $('u-name').value, timeframe: $('u-tf').value })); }
  catch (e) { $('u-out').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
};
async function pine(save) {
  $('p-out').innerHTML = `<span class="note">${save ? 'converting and checking…' : 'converting…'}</span>`;
  try {
    const j = await post('/builder/api/pine', { source: $('p-src').value, name: $('p-name').value, timeframe: $('p-tf').value, save });
    const code = j.source ? `<details style="margin-top:6px"><summary class="note">The Python Tiyaa made</summary><pre class="mono" style="font-size:12px;white-space:pre-wrap;max-height:360px;overflow:auto">${esc(j.source.split('# ---- original')[0])}</pre></details>` : '';
    const head = j.converted && !save ? `<div class="up">✓ Converted "${esc(j.name)}". Inputs: ${esc(Object.entries(j.params || {}).map(([k, v]) => `${k}=${v}`).join(', '))}</div>` : '';
    $('p-out').innerHTML = head + checkHtml(j) + code;
  } catch (e) { $('p-out').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
}
$('p-conv').onclick = () => pine(false);
$('p-save').onclick = () => pine(true);

// ---------------------------------------------------------------- my strategies and results
function resultsHtml(r) {
  if (!r || (!r.markets && !r.running && !r.error)) return '<div class="note">Not tested on the six markets yet.</div>';
  if (r.running) return `<div class="note"><span class="spin"></span> testing on the six markets… (started ${timeHM(r.started)})</div>`;
  if (r.error) return `<div class="down">Test failed: ${esc(r.error)}</div>`;
  const ov = { passes: ['passes on two or more markets: can run automatically there', 'up'], passes_one_market: ['passes on one market only: needs a second', 'muted'], fails: ['passes on no market', 'down'] }[r.overall] || ['', ''];
  const rows = Object.entries(r.markets).map(([m, x]) => {
    if (x.error) return `<tr><td><b>${m}</b></td><td colspan="6" class="down">${esc(x.error)}</td></tr>`;
    const l = x.late || {}; const [vt, vc] = VERD[x.verdict] || [x.verdict, ''];
    return `<tr><td><b>${m}</b> <span class="note">${esc(x.history)}</span></td><td>${l.n ?? 0}</td><td class="${(l.avg_net ?? 0) > 0 ? 'up' : 'down'}">${l.avg_net != null ? l.avg_net.toFixed(3) + 'R' : '—'}</td>
      <td class="note">${l.ci_low != null ? `${l.ci_low.toFixed(2)} … ${l.ci_high.toFixed(2)}` : ''}</td><td>${l.win_pct != null ? l.win_pct.toFixed(0) + '%' : ''}</td>
      <td class="note">${x.p_random_beats != null ? (x.p_random_beats * 100).toFixed(0) + '%' : ''}</td><td class="${vc}"><b>${vt}</b></td></tr>`;
  }).join('');
  const any = Object.values(r.markets).find((x) => x.split);
  return `<div class="${ov[1]}" style="margin:6px 0"><b>${ov[0]}</b> <span class="note">· ${esc(r.timeframe)} bars · tested ${new Date(r.at).toLocaleString()}${any ? ` · judged on ${any.split} → ${any.to}` : ''}</span></div>
    <div style="overflow-x:auto"><table class="tbl" style="width:100%;font-size:13px"><tr class="note"><th align="left">Market</th><th>Trades</th><th>Avg / trade</th><th>Likely range</th><th>Wins</th><th>Coin flips</th><th>Result</th></tr>${rows}</table></div>
    <div class="note" style="margin-top:4px">R = one unit of risk (the stop distance), after costs. Passes on a market: 30+ trades, average above 0, range above 0, and under 5% of coin flips as good.</div>`;
}
let poll = null;
async function loadMine() {
  const j = await getj('/builder/api/mine');
  if (!j.items.length) { $('mine').innerHTML = '<div class="card empty">No strategies yet: build one, upload Python or import Pine Script.</div>'; return; }
  const kindTxt = { builder: 'built with rules', upload: 'uploaded Python', pine: 'from Pine Script' };
  $('mine').innerHTML = j.items.map((s) => `<div class="card"><div class="row" style="gap:10px;flex-wrap:wrap">
      <h3 style="margin:0">${esc(s.name)}</h3><span class="pill">${kindTxt[s.kind]}</span><span class="note mono">${esc(s.key)}</span><span class="spacer"></span>
      <button data-test="${esc(s.key)}" ${s.results?.running ? 'disabled' : ''}>Test on six markets</button>
      ${s.kind === 'builder' ? `<button class="ghost" data-edit="${esc(s.key)}">Edit</button>` : ''}
      <a href="/lab?strategy=${encodeURIComponent(s.key)}" class="note">open in Lab</a>
      <a href="#" class="note down" data-del="${esc(s.key)}">delete</a></div>
      ${s.error ? `<div class="down">This file has an error: ${esc(s.error)}</div>` : `<div class="note" style="margin:4px 0">${esc(s.description || '')}</div>`}
      ${resultsHtml(s.results)}</div>`).join('');
  const running = j.items.some((s) => s.results?.running);
  clearTimeout(poll);
  if (running) poll = setTimeout(loadMine, 4000);
}
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-test]');
  if (t) {
    e.preventDefault();
    try { await post(`/builder/api/test/${encodeURIComponent(t.dataset.test)}`); } catch (err) { alert(err.message); }
    show('mine');
  }
  const ed = e.target.closest('[data-edit]');
  if (ed) { const j = await getj(`/builder/api/spec/${encodeURIComponent(ed.dataset.edit)}`); if (j.spec) loadSpec(j.spec); }
  const d = e.target.closest('[data-del]');
  if (d) {
    e.preventDefault();
    if (!confirm(`Delete ${d.dataset.del}? Its file and test results are removed. Turn it off on the Delta page first if it is running.`)) return;
    try { await post(`/builder/api/strategy/${encodeURIComponent(d.dataset.del)}`, {}, 'DELETE'); } catch (err) { alert(err.message); }
    loadMine();
  }
});

(async () => {
  V = await getj('/builder/api/vocab');
  const tfs = V.timeframes.map((t) => `<option ${t === '1h' ? 'selected' : ''}>${t}</option>`).join('');
  ['b-tf', 'u-tf', 'p-tf'].forEach((id) => { $(id).innerHTML = tfs; });
  $('b-long').appendChild(ruleRow({ left: { k: 'close' }, op: 'crosses_above', right: { k: 'ema', n: 20 } }));
  $('b-short').appendChild(ruleRow({ left: { k: 'close' }, op: 'crosses_below', right: { k: 'ema', n: 20 } }));
  preview();
})();
