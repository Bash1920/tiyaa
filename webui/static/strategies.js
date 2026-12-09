// Analyze page: test the Strategy Lab's strategies on the instrument being analysed.
// Uses the same backtester as the Lab (/lab/api/batch), so the numbers match it.
const ST_VERDICT = {
  promising: ['Promising', 'up'], unsure: ['Unproven', 'warn'], coinflip: ['Coin flip', 'warn'],
  fragile: ['Fails recently', 'down'], loses: ['Loses after costs', 'down'], few: ['Too few trades', 'muted'],
};
const ST_TF = ['5m', '15m', '1h', '4h', '1d'];
const ST_OFF = 'tiyaa.analyze.strategies.off';   // the ones you unticked, so new strategies start ticked
let stList = null;
let stToken = 0;
const stRows = {};

async function stPost(url, body) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    return { ok: r.ok, data };
  } catch (e) { return { ok: false, data: { error: e.message } }; }
}
const stR = (v) => v == null ? '<span class="muted">—</span>' : `<span class="${cls(v)}">${v > 0 ? '+' : ''}${v.toFixed(2)}R</span>`;

// Called by analyze.js each time an instrument loads.
async function initStrategies(symbol, analyzeTf) {
  const el = $('strats');
  if (!el) return;
  ++stToken;   // drop results still arriving for the previous instrument
  if (!stList) {
    try { stList = (await fetch('/lab/api/strategies').then((x) => x.json())).strategies.filter((s) => !s.error); }
    catch { el.innerHTML = '<h3>Strategy tests</h3><div class="errbox">Could not load the strategy list.</div>'; return; }
  }
  const tf = ST_TF.includes(analyzeTf) ? analyzeTf : '1d';   // the Lab has no weekly bars
  let off = [];
  try { off = JSON.parse(localStorage.getItem(ST_OFF)) || []; } catch { /* none saved */ }
  el.innerHTML = `<div class="row"><h3 style="margin:0">Strategy tests · ${esc(symbol)}</h3><span class="spacer"></span>
      <label class="muted" style="font-size:12px">Timeframe <select id="sttf">${ST_TF.map((t) => `<option value="${t}" ${t === tf ? 'selected' : ''}>${esc(TFN[t] || t)}</option>`).join('')}</select></label>
      <label class="muted" style="font-size:12px">History <select id="stbars">
        <option value="1000">1,000 bars</option><option value="3000" selected>3,000 bars</option><option value="6000">6,000 bars</option><option value="20000" title="Crypto only; forex and Indian data stop earlier. The engines take up to a minute.">20,000 bars</option></select></label>
      <button id="strun">Test selected</button></div>
    <div class="row" id="stpick" style="gap:6px 16px;margin:12px 0 4px">
      ${stList.map((s) => `<label style="font-size:13px" title="${esc(s.description)}"><input type="checkbox" value="${esc(s.key)}" ${off.includes(s.key) ? '' : 'checked'}> ${esc(s.name)}</label>`).join('')}
      <span class="chip" id="stall">all</span><span class="chip" id="stnone">none</span></div>
    <div class="note" style="margin-top:4px">Each strategy is backtested on this instrument's own history with the Lab's rules: entry at the next bar's open, a stop is always set, costs are deducted. Nothing is ordered.</div>
    <div id="stout"></div>`;
  const boxes = () => [...document.querySelectorAll('#stpick input')];
  const save = () => localStorage.setItem(ST_OFF, JSON.stringify(boxes().filter((b) => !b.checked).map((b) => b.value)));
  $('stpick').onchange = save;
  $('stall').onclick = () => { boxes().forEach((b) => { b.checked = true; }); save(); };
  $('stnone').onclick = () => { boxes().forEach((b) => { b.checked = false; }); save(); };
  $('strun').onclick = () => runStrategies(symbol, boxes().filter((b) => b.checked).map((b) => b.value));
}

async function runStrategies(symbol, keys) {
  const out = $('stout');
  if (!keys.length) { out.innerHTML = '<div class="empty">Tick at least one strategy.</div>'; return; }
  const my = ++stToken;
  const tf = $('sttf').value, bars = +$('stbars').value;
  const name = (k) => stList.find((s) => s.key === k)?.name || k;
  out.innerHTML = `<div class="scroll" style="margin-top:12px"><table>
    <thead><tr><th style="text-align:left">Strategy</th><th style="text-align:left">Verdict</th><th>Trades</th><th>Win rate</th>
      <th title="Average result per trade after costs, in R (1R = the amount risked)">Avg per trade</th><th>Total</th><th title="Gross wins ÷ gross losses">Profit factor</th>
      <th title="Average per trade on the first 70% of the history">Older 70%</th><th title="Average per trade on the most recent 30%">Recent 30%</th>
      <th title="Share of 300 random-direction runs, with the same entries, stops, targets and holding times, that this strategy beat">Beats coin flip</th>
      <th style="text-align:left">Signal on last bar</th><th></th></tr></thead>
    <tbody>${keys.map((k) => `<tr id="st-${esc(k)}"><td class="txt">${esc(name(k))}</td><td class="txt muted" colspan="11"><span class="spin"></span> testing…</td></tr>
      <tr id="stsum-${esc(k)}" hidden><td colspan="12" class="txt" style="white-space:normal"></td></tr>`).join('')}</tbody></table></div>
    <div id="stfoot"></div>`;
  $('strun').disabled = true;
  let info = null;
  const one = async (k) => {
    const r = await stPost('/lab/api/batch', { strategies: [k], symbols: [symbol], timeframe: tf, bars });
    if (my !== stToken) return;
    const row = r.data?.rows?.[0];
    const tr = $(`st-${k}`);
    if (!tr) return;
    if (!r.ok || !row || row.error) {
      tr.innerHTML = `<td class="txt">${esc(name(k))}</td><td class="txt down" colspan="11">${esc(row?.error || r.data?.error || 'failed')}</td>`;
      return;
    }
    info = info || row;
    tr.innerHTML = rowHtml(row, symbol, tf, bars);
    stRows[k] = { row, symbol, tf };
  };
  // A few at a time: the engine strategies are slower, and the first run fills the data cache.
  await one(keys[0]);
  const rest = keys.slice(1);
  const workers = Array.from({ length: Math.min(3, rest.length) }, async () => { while (rest.length) await one(rest.shift()); });
  await Promise.all(workers);
  if (my !== stToken) return;
  $('strun').disabled = false;
  $('stfoot').innerHTML = footHtml(info, tf);
}

function rowHtml(x, symbol, tf, bars) {
  const a = x.all || {}, f = x.first || {}, rc = x.recent || {};
  const [vt, vc] = ST_VERDICT[x.verdict?.code] || [x.verdict?.code || '—', ''];
  const beat = x.p_random_beats == null ? '<span class="muted">—</span>'
    : `<span class="${x.p_random_beats <= 0.05 ? 'up' : 'muted'}">${((1 - x.p_random_beats) * 100).toFixed(0)}%</span>`;
  const n = x.now;
  const now = n ? `<span class="sig ${n.side === 'LONG' ? 'BUY' : 'SELL'}">${n.side}</span>
      <span class="muted" style="font-size:12px">stop ${fnum(n.stop)}${n.target != null ? ` · target ${fnum(n.target)}` : ''}</span>`
    : '<span class="muted">none</span>';
  const link = `/lab?tab=test&strategy=${encodeURIComponent(x.strategy)}&s=${encodeURIComponent(symbol)}&tf=${tf}&bars=${bars}`;
  return `<td class="txt">${esc(x.name || x.strategy)}</td>
    <td class="txt"><span class="${vc}" title="${esc(x.verdict?.text || '')}">${esc(vt)}</span></td>
    <td>${a.n ?? 0}</td><td>${a.win_pct != null ? a.win_pct.toFixed(0) + '%' : '—'}</td>
    <td>${stR(a.avg_net)}</td><td>${stR(a.total_net)}</td>
    <td>${a.profit_factor != null ? a.profit_factor.toFixed(2) : '—'}</td>
    <td>${stR(f.avg_net)} <span class="muted" style="font-size:11px">${f.n ?? 0}</span></td>
    <td>${stR(rc.avg_net)} <span class="muted" style="font-size:11px">${rc.n ?? 0}</span></td>
    <td>${beat}</td><td class="txt">${now}</td>
    <td style="white-space:nowrap"><a href="#" data-stsum="${esc(x.strategy)}" style="font-size:12px">summary ▾</a> · <a href="${link}" style="font-size:12px">details →</a></td>`;
}

document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-stsum]');
  if (!a) return;
  e.preventDefault();
  const k = a.dataset.stsum, tr = $(`stsum-${k}`), s = stRows[k];
  if (!tr || !s) return;
  if (!tr.hidden) { tr.hidden = true; a.textContent = 'summary ▾'; return; }
  if (!tr.firstElementChild.innerHTML) tr.firstElementChild.innerHTML = summaryHtml(s.row.summary, { strategy: s.row.name, symbol: s.symbol, timeframe: s.tf });
  tr.hidden = false; a.textContent = 'summary ▴';
});

function footHtml(x, tf) {
  const data = x ? `Data: ${x.bars} ${esc(TFN[tf] || tf)} bars from ${esc(x.source)} since ${esc(new Date(x.from).toLocaleDateString())} · costs ${(x.fee * 100).toFixed(2)}% per round trip.
    ${x.capped ? ' Indian instruments come through the backend, which gives at most 1,000 bars.' : ''}` : '';
  return `<p class="note">${data}</p>
    <p class="note"><b>How to read it.</b> Win rate alone can mislead: a strategy that wins 70% of trades can still lose money if its losses are bigger.
    Look at <b>Avg per trade</b> (after costs; 1R = the amount risked) and whether it holds in the <b>Recent 30%</b>.
    <b>Beats coin flip</b> is the share of 300 random-direction runs with the same entries, stops and targets that the strategy beat; green means it beat at least 95% of them.
    <b>Signal on last bar</b> is what the strategy says on the latest completed bar: trust it only as far as the verdict next to it.
    Small numbers next to the older and recent results are trade counts. Hover a verdict for its reason; "details" opens the full test in the Strategy Lab.</p>`;
}
