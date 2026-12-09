// Strategy Lab page.
const SYMS = ['BTCUSD', 'ETHUSD', 'SOLUSD', 'XAUUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'NIFTY', 'BANKNIFTY', 'AAPL'];
const VERDICT = {
  promising: ['Promising', 'up'], unsure: ['Unproven', 'warn'], coinflip: ['No better than a coin flip', 'warn'],
  fragile: ['Fails on recent data', 'down'], loses: ['Loses after costs', 'down'], few: ['Too few trades', 'muted'],
};
let strategies = [];
let eqChart = null;

async function post(url, body) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    return { ok: r.ok, data };
  } catch (e) { return { ok: false, data: { error: e.message } }; }
}
const R = (v, d = 3) => v == null ? '—' : `<span class="${cls(v)}">${v > 0 ? '+' : ''}${v.toFixed(d)}R</span>`;
const pct = (v) => v == null ? '—' : `${v.toFixed(0)}%`;

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach((t) => t.onclick = () => showTab(t.dataset.tab));
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === name));
  for (const s of ['test', 'compare', 'add', 'log']) $(`tab-${s}`).hidden = s !== name;
  if (name === 'log') loadLog();
  if (name === 'add') loadTemplate();
  history.replaceState(null, '', `?tab=${name}`);
}

// ---------- strategies ----------
async function loadStrategies() {
  const r = await fetch('/lab/api/strategies').then((x) => x.json());
  strategies = r.strategies;
  $('folder').textContent = r.folder;
  const keep = $('strat').value;
  $('strat').innerHTML = strategies.map((s) => `<option value="${esc(s.key)}">${esc(s.name)}${s.error ? ' (error)' : ''}</option>`).join('');
  if (keep && strategies.some((s) => s.key === keep)) $('strat').value = keep;
  showStrategy();
  $('cmpstrats').innerHTML = strategies.filter((s) => !s.error).map((s) => `<label style="font-size:13px">
    <input type="checkbox" value="${esc(s.key)}" ${s.engine ? '' : 'checked'}> ${esc(s.name)}</label>`).join('');
  return r;
}
function showStrategy() {
  const s = strategies.find((x) => x.key === $('strat').value);
  if (!s) return;
  $('sdesc').innerHTML = s.error ? `<span class="down">${esc(s.error)}</span>` : `${esc(s.description)}<br><span class="muted">Suits: ${esc(s.markets)} · file ${esc(s.key)}.py</span>`;
  $('params').innerHTML = Object.entries(s.params || {}).map(([k, v]) => `<label class="muted" style="font-size:12px">${esc(k)}<br>
    <input data-p="${esc(k)}" value="${esc(v)}" style="width:90px"></label>`).join('') || '<span class="muted">none</span>';
}
$('strat').onchange = showStrategy;
$('symchips').innerHTML = SYMS.map((s) => `<span class="chip" data-s="${s}">${s}</span>`).join('');
$('symchips').onclick = (e) => { if (e.target.dataset?.s) $('sym').value = e.target.dataset.s; };

// ---------- run one ----------
$('run').onclick = async () => {
  const params = {};
  document.querySelectorAll('[data-p]').forEach((i) => { params[i.dataset.p] = i.value; });
  const body = { strategy: $('strat').value, symbol: $('sym').value.trim(), timeframe: $('tf').value,
    bars: +$('bars').value, params, fee_pct: $('fee').value.trim() };
  $('result').innerHTML = `<div class="card empty"><span class="spin"></span>Backtesting ${esc(body.symbol)} ${esc(body.timeframe)} (${body.bars} bars)…</div>`;
  $('run').disabled = true;
  const r = await post('/lab/api/run', body);
  $('run').disabled = false;
  if (!r.ok) { $('result').innerHTML = `<div class="errbox"><pre style="margin:0;white-space:pre-wrap">${esc(r.data.error)}</pre></div>`; return; }
  renderResult(r.data);
};

function mcard(title, m, sub = '') {
  if (!m || !m.n) return `<div class="card"><h3>${title}</h3><div class="muted">No trades</div></div>`;
  return `<div class="card"><h3>${title}</h3>${sub ? `<div class="muted" style="font-size:12px;margin:-4px 0 8px">${sub}</div>` : ''}
    <div class="mono" style="font-size:22px;font-weight:600">${R(m.avg_net)}</div>
    <div class="muted" style="font-size:12px;margin-bottom:8px">average per trade after costs</div>
    <div class="kv">
      <span>Trades</span><span class="v">${m.n}</span>
      <span>Win rate</span><span class="v">${pct(m.win_pct)}</span>
      <span>Total</span><span class="v">${R(m.total_net, 1)}</span>
      <span>Before costs</span><span class="v">${R(m.avg_gross)}</span>
      <span>Costs per trade</span><span class="v">${R(-m.fee_r)}</span>
      <span>Profit factor</span><span class="v">${m.profit_factor != null ? m.profit_factor.toFixed(2) : '—'}</span>
      <span>Max drawdown</span><span class="v down">${m.max_dd.toFixed(1)}R</span>
      <span>Worst losing streak</span><span class="v">${m.worst_streak}</span>
      <span>Avg bars held</span><span class="v">${m.avg_bars.toFixed(1)}</span>
      <span>95% range of avg</span><span class="v">${R(m.ci_low, 2)} … ${R(m.ci_high, 2)}</span>
    </div></div>`;
}

function renderResult(d) {
  const [vt, vc] = VERDICT[d.verdict.code] || [d.verdict.code, ''];
  const b = d.baseline;
  const split = d.split_time ? new Date(d.split_time).toLocaleDateString() : '';
  const now = d.now ? `<div class="card"><h3>Signal on the latest bar</h3>
      <div class="lean ${d.now.side === 'LONG' ? 'up' : 'down'}">${d.now.side}</div>
      <div class="kv"><span>Reference close</span><span class="v">${fnum(d.now.ref_close)}</span>
      <span>Stop</span><span class="v down">${fnum(d.now.stop)}</span>
      <span>Target</span><span class="v up">${d.now.target != null ? fnum(d.now.target) : 'trailing / exit rule'}</span>
      <span>Bar</span><span class="v">${new Date(d.now.bar_time).toLocaleString()}</span></div>
      <p class="note">Entry would be the next bar's open. Read it together with the verdict above.</p></div>`
    : `<div class="card"><h3>Signal on the latest bar</h3><div class="muted">None. The strategy is flat on the last completed bar.</div></div>`;
  $('result').innerHTML = `
    <div class="card" style="border-color:var(--line)">
      <div class="row"><div class="lean ${vc}" style="margin:0">${vt}</div><span class="spacer"></span>
        <span class="muted" style="font-size:12px">${esc(d.strategy.name)} · ${esc(d.data.symbol)} ${esc(d.data.timeframe)} · ${d.data.bars} bars from ${esc(d.data.source)}
        (${new Date(d.data.from).toLocaleDateString()} – ${new Date(d.data.to).toLocaleDateString()}) · cost ${(d.fee * 100).toFixed(3)}% · ${d.seconds}s</span></div>
      <div style="margin-top:6px">${esc(d.verdict.text)}</div>
      ${d.data.capped ? '<div class="warnbox">Indian instruments come through the backend, which serves at most 1000 bars.</div>' : ''}
    </div>
    <div class="section">${summaryHtml(d.summary, { strategy: d.strategy.name, symbol: d.data.symbol, timeframe: d.data.timeframe })}</div>
    <div class="grid section" style="grid-template-columns:repeat(4,minmax(220px,1fr))">
      ${mcard('All history', d.all)}
      ${mcard('First 70%', d.first, `before ${split}`)}
      ${mcard('Recent 30%', d.recent, `from ${split}: the strategy's unseen-future check`)}
      <div class="card"><h3>Coin flip, same exits</h3>
        ${b ? `<div class="mono" style="font-size:22px;font-weight:600">${R(b.mean)}</div>
          <div class="muted" style="font-size:12px;margin-bottom:8px">average of ${b.runs} random-direction runs</div>
          <div class="kv"><span>Best 5% of coin flips</span><span class="v">${R(b.p95)}</span>
          <span>Coin flips that beat it</span><span class="v ${d.p_random_beats > 0.05 ? 'warn' : 'up'}">${(d.p_random_beats * 100).toFixed(1)}%</span></div>
          <p class="note">Same entry bars, stop and target distances and holding time; only the direction is random. Under 5% here means the signal's direction adds something beyond the exits.</p>`
        : '<div class="muted">Needs at least 5 trades.</div>'}
      </div>
    </div>
    <div class="grid section" style="grid-template-columns:2fr 1fr">
      <div class="card"><div class="row"><h3 style="margin:0">Equity in R, after costs</h3><span class="spacer"></span>
        <span class="muted" style="font-size:12px">dashed line: start of the recent 30%</span></div>
        <div id="eq" style="height:280px;margin-top:8px"></div></div>
      ${now}
    </div>
    <div class="card section"><h3>Trades (latest ${Math.min(d.trades.length, 100)} of ${d.all.n || 0})</h3><div class="scroll" style="max-height:420px;overflow:auto"><table>
      <thead><tr><th>Entry time</th><th style="text-align:left">Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Exit</th><th style="text-align:left">How</th><th>Bars</th><th>Risk</th><th>R gross</th><th>R net</th></tr></thead>
      <tbody>${d.trades.slice(-100).reverse().map((t) => `<tr><td>${new Date(t.entry_time).toLocaleString()}</td>
        <td class="txt ${t.side === 'LONG' ? 'up' : 'down'}">${t.side}</td><td>${fnum(t.entry)}</td><td>${fnum(t.stop)}</td>
        <td>${t.target != null ? fnum(t.target) : '—'}</td><td>${fnum(t.exit)}</td><td class="txt">${esc(t.outcome)}</td>
        <td>${t.bars}</td><td>${t.risk_pct.toFixed(2)}%</td><td>${R(t.r_gross, 2)}</td><td>${R(t.r_net, 2)}</td></tr>`).join('')}</tbody></table></div></div>`;
  drawEquity(d);
}

function drawEquity(d) {
  const box = $('eq');
  if (!window.LightweightCharts || !d.equity.length) { box.innerHTML = '<div class="empty">No trades to plot.</div>'; return; }
  if (eqChart) { eqChart.remove(); eqChart = null; }
  eqChart = LightweightCharts.createChart(box, {
    autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#8b97b0' },
    grid: { vertLines: { color: 'rgba(36,48,73,.4)' }, horzLines: { color: 'rgba(36,48,73,.4)' } },
    timeScale: { borderColor: '#243049' }, rightPriceScale: { borderColor: '#243049' },
  });
  const off = -new Date().getTimezoneOffset() * 60;
  const seen = new Set();
  const pts = [];
  for (const [t, v] of d.equity) {
    let s = Math.floor(t / 1000) + off;
    while (seen.has(s)) s += 1;          // two exits on one bar: keep both points
    seen.add(s);
    pts.push({ time: s, value: v });
  }
  const last = pts.at(-1).value;
  const line = eqChart.addBaselineSeries({ baseValue: { type: 'price', price: 0 },
    topLineColor: '#22c55e', bottomLineColor: '#ef4444',
    topFillColor1: 'rgba(34,197,94,.18)', topFillColor2: 'rgba(34,197,94,.02)',
    bottomFillColor1: 'rgba(239,68,68,.02)', bottomFillColor2: 'rgba(239,68,68,.18)' });
  line.setData(pts);
  if (d.split_time) {
    const st = Math.floor(d.split_time / 1000) + off;
    const marker = pts.find((p) => p.time >= st);
    if (marker) line.setMarkers([{ time: marker.time, position: last >= 0 ? 'belowBar' : 'aboveBar', color: '#60a5fa', shape: 'arrowUp', text: 'recent 30%' }]);
  }
  eqChart.timeScale().fitContent();
}

// ---------- compare ----------
$('cmprun').onclick = async () => {
  const strategies_ = [...document.querySelectorAll('#cmpstrats input:checked')].map((i) => i.value);
  const symbols = $('cmpsyms').value.split(',').map((s) => s.trim()).filter(Boolean);
  if (!strategies_.length || !symbols.length) return;
  $('cmpout').innerHTML = `<div class="card empty"><span class="spin"></span>Running ${strategies_.length * symbols.length} backtests…</div>`;
  $('cmprun').disabled = true;
  const r = await post('/lab/api/batch', { strategies: strategies_, symbols, timeframe: $('cmptf').value, bars: +$('cmpbars').value });
  $('cmprun').disabled = false;
  if (!r.ok) { $('cmpout').innerHTML = `<div class="errbox">${esc(r.data.error)}</div>`; return; }
  const rows = r.data.rows;
  const names = Object.fromEntries(strategies.map((s) => [s.key, s.name]));
  const body = rows.map((x, i) => {
    if (x.error) return `<tr><td class="txt">${esc(names[x.strategy] || x.strategy)}</td><td>${esc(x.symbol)}</td><td class="txt down" colspan="8">${esc(x.error)}</td></tr>`;
    const [vt, vc] = VERDICT[x.verdict.code] || [x.verdict.code, ''];
    return `<tr><td class="txt">${esc(x.name)}</td><td>${esc(x.symbol)}</td><td>${x.all.n || 0}</td><td>${pct(x.all.win_pct)}</td>
      <td>${R(x.all.avg_net)}</td><td>${R(x.recent.avg_net)}</td>
      <td class="${x.p_random_beats != null && x.p_random_beats <= 0.05 ? 'up' : 'muted'}">${x.p_random_beats != null ? (x.p_random_beats * 100).toFixed(0) + '%' : '—'}</td>
      <td class="txt ${vc}">${vt}</td><td class="txt">${x.now ? `<span class="${x.now.side === 'LONG' ? 'up' : 'down'}">${x.now.side}</span>` : '<span class="muted">flat</span>'}</td>
      <td><a href="#" data-cmpsum="${i}" style="font-size:12px">summary ▾</a></td></tr>
      <tr id="cmpsum-${i}" hidden><td colspan="10" class="txt" style="white-space:normal"></td></tr>`;
  }).join('');
  window._cmpRows = rows; window._cmpTf = r.data.timeframe;
  const good = rows.filter((x) => x.verdict?.code === 'promising').length;
  $('cmpout').innerHTML = `<div class="card"><div class="row"><h3 style="margin:0">${r.data.timeframe} · ${rows.length} backtests</h3><span class="spacer"></span>
    <span class="muted" style="font-size:12px">${good} promising</span></div>
    <div class="scroll"><table><thead><tr><th>Strategy</th><th>Instrument</th><th>Trades</th><th>Win</th><th>Avg net</th><th>Recent 30%</th><th>Coin flips that beat it</th><th style="text-align:left">Verdict</th><th style="text-align:left">Now</th><th></th></tr></thead>
    <tbody>${body}</tbody></table></div>
    <p class="note">With ${rows.length} tests, about ${Math.max(1, Math.round(rows.length * 0.05))} could look "promising" by luck alone. A strategy earns trust by working across instruments, not in one cell.</p></div>`;
};

$('cmpout').addEventListener('click', (e) => {
  const a = e.target.closest('[data-cmpsum]');
  if (!a) return;
  e.preventDefault();
  const i = +a.dataset.cmpsum, tr = $(`cmpsum-${i}`), x = window._cmpRows[i];
  if (!tr.hidden) { tr.hidden = true; a.textContent = 'summary ▾'; return; }
  if (!tr.firstElementChild.innerHTML) tr.firstElementChild.innerHTML = summaryHtml(x.summary, { strategy: x.name, symbol: x.symbol, timeframe: window._cmpTf });
  tr.hidden = false; a.textContent = 'summary ▴';
});

// ---------- add ----------
async function loadTemplate() {
  if ($('tpl').textContent) return;
  $('tpl').textContent = await fetch('/lab/api/template').then((r) => r.text());
}
$('reload').onclick = async () => {
  const before = strategies.length;
  await loadStrategies();
  $('reloadmsg').textContent = `${strategies.length} strategies${strategies.length > before ? ` (${strategies.length - before} new)` : ''}.`;
};

// ---------- log ----------
async function loadLog() {
  const r = await fetch('/lab/api/runs').then((x) => x.json());
  if (!r.total) { $('logout').innerHTML = '<div class="empty">No runs yet.</div>'; return; }
  const body = r.runs.map((x) => {
    const [vt, vc] = VERDICT[x.verdict] || [x.verdict, ''];
    return `<tr><td>${new Date(x.at).toLocaleString()}</td><td class="txt">${esc(x.name)}</td><td>${esc(x.symbol)}</td><td>${esc(x.timeframe)}</td>
      <td>${x.bars}</td><td>${x.n}</td><td>${R(x.avg_net)}</td><td>${R(x.recent_avg_net)}</td><td class="txt ${vc}">${vt}</td></tr>`;
  }).join('');
  $('logout').innerHTML = `<div class="row"><h3 style="margin:0">Every run, newest first</h3><span class="spacer"></span>
    <span class="muted" style="font-size:12px">${r.total} runs in total</span></div>
    <div class="warnbox">You have run ${r.total} backtests. The more you run, the more will look good by chance:
      about 1 in 20 tests of a strategy with no edge still clears a 5% bar. Trust what keeps working across instruments and over time.</div>
    <div class="scroll"><table><thead><tr><th>When</th><th style="text-align:left">Strategy</th><th>Instrument</th><th>TF</th><th>Bars</th><th>Trades</th><th>Avg net</th><th>Recent 30%</th><th style="text-align:left">Verdict</th></tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

// Opened from Analyze's "details" link: fill in the test and run it.
const pre = { strategy: qs('strategy'), s: qs('s'), tf: qs('tf'), bars: qs('bars') };
loadStrategies().then(() => {
  showTab(qs('tab') || 'test');
  if (pre.strategy && strategies.some((x) => x.key === pre.strategy) && pre.s) {
    $('strat').value = pre.strategy; showStrategy();
    $('sym').value = pre.s;
    if (pre.tf && [...$('tf').options].some((o) => o.value === pre.tf)) $('tf').value = pre.tf;
    if (pre.bars) $('bars').value = pre.bars;
    $('run').click();
  }
});

// ---------------------------------------------------------------- costs (one setting for the whole system)
async function loadCosts() {
  const c = await fetch('/api/costs').then((r) => r.json());
  document.getElementById('costrows').innerHTML = Object.entries(c).map(([k, v]) => `<label class="note" style="display:flex;flex-direction:column;gap:2px">
      ${v.label}<span><input data-cost="${k}" value="${v.pct}" style="width:80px"> %${v.custom ? '' : ' <span class="muted">(default)</span>'}</span></label>`).join('');
}
document.getElementById('costsave').onclick = async () => {
  const body = {};
  document.querySelectorAll('[data-cost]').forEach((i) => { body[i.dataset.cost] = +i.value; });
  const r = await fetch('/api/costs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json();
  document.getElementById('costmsg').textContent = r.ok ? 'Saved. New plans and tests use these.' : (d.error || 'Not saved');
  if (r.ok) loadCosts();
};
loadCosts();
