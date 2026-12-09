// Analyze: one instrument across timeframes, plus the engine's signals with
// their measured results. No combined score: each read stands on its own.
const CHIPS = ['NIFTY', 'BANKNIFTY', 'SENSEX', 'NSE:RELIANCE', 'CRUDEOIL', 'BTCUSD.P', 'BTCUSD', 'ETHUSD', 'XAUUSD', 'EURUSD', 'GBPUSD', 'AAPL'];
const SOURCE = { groww: 'Groww (live)', upstox: 'Upstox', delta: 'Delta Exchange', binance: 'Binance', yahoo: 'Yahoo' };
const TFN = { '5m': '5 min', '15m': '15 min', '1h': '1 hour', '4h': '4 hour', '1d': '1 day', '1w': '1 week' };
let chart = null;
let stopQuote = null;
let token = 0;   // ignore responses from a previous symbol

$('chips').innerHTML = CHIPS.map((s) => `<span class="chip" data-s="${s}">${s}</span>`).join('');
$('chips').onclick = (e) => { const s = e.target.dataset?.s; if (s) { $('sym').value = s; run(); } };
$('f').onsubmit = (e) => { e.preventDefault(); run(); };
$('tf').onchange = () => run();

async function run() {
  const s = $('sym').value.trim().toUpperCase();
  const tf = $('tf').value;
  if (!s) return;
  const my = ++token;
  history.replaceState(null, '', `?s=${encodeURIComponent(s)}&tf=${tf}`);
  if (stopQuote) { stopQuote(); stopQuote = null; }
  $('out').innerHTML = `
    <div id="head" class="card"><div class="empty"><span class="spin"></span>Analysing ${esc(s)}…</div></div>
    <div id="sentstrip" style="margin-top:10px"></div>
    <div class="grid section" style="grid-template-columns:2fr 1fr">
      <div class="card"><div class="row"><h3 style="margin:0" id="charttitle">Chart</h3><span class="spacer"></span>
        <span class="muted" style="font-size:12px">SMA 20 · SMA 50 · Bollinger bands · nearest levels</span></div>
        <div id="chart" class="chartbox" style="margin-top:8px"></div></div>
      <div class="card" id="levels"><h3>Levels</h3></div>
    </div>
    <div class="card section" id="sigs"><h3>Engine signals by timeframe</h3><div class="empty"><span class="spin"></span>Running the engine on 5m · 15m · 1h · 4h · 1d…</div></div>
    <div class="card section" id="strats"><h3>Strategy tests</h3></div>
    <div class="card section" id="frames"><h3>Timeframe read</h3></div>`;
  const [ins, sb] = [api(`insight/${encodeURIComponent(s)}?tf=${tf}`), api(`signal-board/${encodeURIComponent(s)}`)];
  const r = await ins;
  if (my !== token) return;
  if (!r.ok || !r.data?.success) {
    $('out').innerHTML = `<div class="errbox">${esc(r.data?.error || errText(r))}${r.data?.details ? ' · ' + esc(r.data.details) : ''}${r.data?.hint ? ' · ' + esc(r.data.hint) : ''}</div>`;
    return;
  }
  renderInsight(r.data, s);
  loadSentimentStrip($('sentstrip'), s);
  initStrategies(s, tf);
  const b = await sb;
  if (my !== token) return;
  renderSignals(b);
}

function renderInsight(d, s) {
  const P = d.frames[d.primary] || {};
  const yr = d.year_range;
  $('head').innerHTML = `<div class="row" style="align-items:flex-end;gap:28px">
      <div><h1>${esc(d.canonical || d.symbol)}</h1>
        <div class="muted" style="font-size:12px">${esc(d.resolved)} · ${esc(SOURCE[d.source] || d.source)} · last completed ${esc(TFN[d.primary] || d.primary)} bar ${P.last_time ? esc(new Date(P.last_time).toLocaleString()) : ''}</div></div>
      <div><div class="mono" style="font-size:26px;font-weight:600">${fnum(P.close)}</div>
        <div class="mono ${cls(P.change_pct)}" style="font-size:13px">${fpct(P.change_pct)} <span class="muted">vs previous bar</span></div></div>
      <div id="live"></div>
      ${yr ? `<div style="min-width:220px"><div class="muted" style="font-size:12px">52-week range · ${fpct(yr.from_high_pct)} from high</div>
        <div class="range"><div class="bar"><i style="left:calc(${Math.max(0, Math.min(100, (yr.position ?? 0) * 100)).toFixed(1)}% - 1px)"></i></div>
        <div class="lab"><span>${fnum(yr.low)}</span><span>${fnum(yr.high)}</span></div></div></div>` : ''}
    </div>`;

  // Live strip for NSE/BSE instruments when Groww is configured (404 otherwise: nothing shown).
  const loadLive = async () => {
    const q = await api(`quote/${encodeURIComponent(s)}`);
    if (!q.ok || !q.data?.available || !$('live')) { if ($('live')) $('live').innerHTML = ''; return; }
    const x = q.data;
    $('live').innerHTML = `<div class="muted" style="font-size:12px"><b class="up">LIVE</b> Groww</div>
      <div class="mono" style="font-size:20px;font-weight:600">${fnum(x.ltp)}</div>
      <div class="mono ${cls(x.change)}" style="font-size:12px">${fsg(x.change)} (${fpct(x.change_pct)}) · day ${fnum(x.low)}–${fnum(x.high)}</div>`;
  };
  if (/^\^|\.(NS|BO)$/.test(d.resolved)) { loadLive(); stopQuote = every(5_000, loadLive); }

  drawChart(P, d.primary);
  renderLevels(P);
  renderFrames(d);
}

function drawChart(P, tf) {
  $('charttitle').textContent = `Chart · ${TFN[tf] || tf}`;
  const box = $('chart');
  if (!window.LightweightCharts || !P.chart) { box.innerHTML = '<div class="empty">Chart unavailable.</div>'; return; }
  if (chart) { chart.remove(); chart = null; }
  chart = LightweightCharts.createChart(box, {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: '#8b97b0' },
    grid: { vertLines: { color: 'rgba(36,48,73,.4)' }, horzLines: { color: 'rgba(36,48,73,.4)' } },
    timeScale: { timeVisible: !['1d', '1w'].includes(tf), borderColor: '#243049' },
    rightPriceScale: { borderColor: '#243049' },
    crosshair: { mode: 0 },
  });
  const c = P.chart;
  const off = -new Date().getTimezoneOffset() * 60;   // show local time on the axis
  const t = (i) => Math.floor(c.time[i] / 1000) + off;
  const candles = chart.addCandlestickSeries({ upColor: '#22c55e', downColor: '#ef4444', borderVisible: false, wickUpColor: '#22c55e', wickDownColor: '#ef4444' });
  candles.setData(c.time.map((_, i) => ({ time: t(i), open: c.open[i], high: c.high[i], low: c.low[i], close: c.close[i] })));
  const line = (key, color, width = 1, style = 0) => {
    const s = chart.addLineSeries({ color, lineWidth: width, lineStyle: style, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    s.setData(c.time.map((_, i) => c[key][i] == null ? null : { time: t(i), value: c[key][i] }).filter(Boolean));
  };
  line('sma20', '#60a5fa', 2); line('sma50', '#f59e0b', 2);
  line('bb_upper', 'rgba(139,151,176,.5)', 1, 2); line('bb_lower', 'rgba(139,151,176,.5)', 1, 2);
  for (const L of (P.levels?.support || []).slice(0, 2)) candles.createPriceLine({ price: L.price, color: 'rgba(34,197,94,.7)', lineWidth: 1, lineStyle: 1, title: 'S' });
  for (const L of (P.levels?.resistance || []).slice(0, 2)) candles.createPriceLine({ price: L.price, color: 'rgba(239,68,68,.7)', lineWidth: 1, lineStyle: 1, title: 'R' });
  chart.timeScale().fitContent();
}

function renderLevels(P) {
  const L = P.levels || {};
  const row = (x) => `<tr><td>${fnum(x.price)}</td><td class="${cls(x.distance_pct)}">${fpct(x.distance_pct)}</td><td class="muted">${x.distance_atr != null ? x.distance_atr.toFixed(1) + ' ATR' : ''}</td></tr>`;
  const m = P.momentum || {}, v = P.volatility || {}, tr = P.trend || {};
  $('levels').innerHTML = `<h3>Levels</h3>
    <div class="muted" style="font-size:12px;margin-bottom:4px">Resistance above</div>
    <table><tbody>${(L.resistance || []).slice(0, 4).map(row).join('') || '<tr><td class="muted">none found</td></tr>'}</tbody></table>
    <div class="muted" style="font-size:12px;margin:10px 0 4px">Support below</div>
    <table><tbody>${(L.support || []).slice(0, 4).map(row).join('') || '<tr><td class="muted">none found</td></tr>'}</tbody></table>
    <h3 style="margin-top:16px">Now</h3>
    <div class="kv">
      <span>Trend</span><span class="v ${tr.label === 'up' ? 'up' : tr.label === 'down' ? 'down' : 'muted'}">${esc(tr.label || '—')}</span>
      <span>RSI 14</span><span class="v">${m.rsi ?? '—'} <span class="muted">${esc(m.rsi_label || '')}</span></span>
      <span>MACD</span><span class="v ${m.macd_side === 'bullish' ? 'up' : m.macd_side === 'bearish' ? 'down' : ''}">${esc(m.macd_side || '—')}</span>
      <span>ATR</span><span class="v">${fnum(v.atr)} <span class="muted">(${v.atr_pct ?? '—'}%)</span></span>
      <span>Patterns</span><span class="v">${(P.patterns || []).map((p) => `<span class="${p.direction === 'bullish' ? 'up' : p.direction === 'bearish' ? 'down' : ''}">${esc(p.type)}</span>`).join(', ') || '—'}</span>
    </div>`;
}

function renderFrames(d) {
  const rows = d.order.map((tf) => {
    const f = d.frames[tf];
    if (!f || f.error) return `<tr><td>${esc(TFN[tf] || tf)}</td><td class="txt muted" colspan="9">${esc(f?.error || 'unavailable')}</td></tr>`;
    const tr = f.trend || {}, m = f.momentum || {}, v = f.volatility || {}, vol = f.volume || {};
    return `<tr><td>${esc(TFN[tf] || tf)}</td><td>${fnum(f.close)}</td><td class="${cls(f.change_pct)}">${fpct(f.change_pct)}</td>
      <td class="${tr.label === 'up' ? 'up' : tr.label === 'down' ? 'down' : 'muted'}">${esc(tr.label || '—')}</td>
      <td>${esc(tr.vs_sma200 || '—')}</td><td>${m.rsi ?? '—'}</td>
      <td class="${m.macd_side === 'bullish' ? 'up' : m.macd_side === 'bearish' ? 'down' : ''}">${esc(m.macd_side || '—')}</td>
      <td>${v.atr_pct != null ? v.atr_pct + '%' : '—'}</td><td>${v.bb_pct_b != null ? v.bb_pct_b.toFixed(2) : '—'}</td>
      <td>${vol.available ? vol.ratio + '×' : '—'}</td>
      <td class="txt">${(f.patterns || []).map((p) => esc(p.type)).join(', ') || '<span class="muted">—</span>'}</td></tr>`;
  }).join('');
  $('frames').innerHTML = `<h3>Timeframe read</h3><div class="scroll"><table>
    <thead><tr><th>Timeframe</th><th>Close</th><th>Change</th><th>Trend</th><th>vs SMA200</th><th>RSI</th><th>MACD</th><th>ATR</th><th>BB %b</th><th>Volume</th><th style="text-align:left">Patterns</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="note">Each read is descriptive. Tiyaa does not add them into one score: tallying them was measured and did not predict outcomes.</p>`;
}

function renderSignals(r) {
  const el = $('sigs');
  if (!r.ok || !r.data?.frames) { el.innerHTML = `<h3>Engine signals by timeframe</h3><div class="errbox">${esc(errText(r))}</div>`; return; }
  const d = r.data;
  const R = (v) => v == null ? '<span class="muted">—</span>' : `<span class="${cls(v)}">${v > 0 ? '+' : ''}${v.toFixed(3)}R</span>`;
  const rows = d.frames.map((f) => {
    if (f.error) return `<tr><td>${esc(TFN[f.timeframe] || f.timeframe)}</td><td class="txt muted" colspan="8">${esc(f.error)}</td></tr>`;
    const m = f.measured || {};
    const valid = f.valid_until ? `${new Date(f.valid_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${f.bars_left != null ? ` · ${f.bars_left} bars` : ''}` : '—';
    return `<tr><td>${esc(TFN[f.timeframe] || f.timeframe)}</td>
      <td><span class="sig ${esc(f.signal)}">${esc(f.signal)}</span></td>
      <td>${f.signal === 'HOLD' ? '—' : fnum(f.entry)}</td><td class="down">${fnum(f.stop)}</td><td class="up">${fnum(f.target)}</td>
      <td class="${f.rr_below_1 ? 'warn' : ''}">${f.rr != null ? f.rr.toFixed(2) : '—'}</td><td>${valid}</td>
      <td>${R(m.timeframe_net_r)} <span class="muted">/ OOS</span> ${R(m.timeframe_oos_r)}</td>
      <td class="txt" style="font-size:12px;max-width:420px">${esc(f.reason || '')}${m.note ? `<div class="muted">${esc(m.note)}</div>` : ''}</td></tr>`;
  }).join('');
  el.innerHTML = `<div class="row"><h3 style="margin:0">Engine signals by timeframe · ${esc(String(d.engine || '').toUpperCase())}</h3><span class="spacer"></span>
      <span class="muted" style="font-size:12px">updated ${esc(timeHM(Date.parse(d.timestamp)))}</span></div>
    <div class="warnbox">Read the "Measured" column first. It is this engine's average result per trade after 0.10% round-trip costs, on all history and on data held out of sample (OOS). A negative number means the engine has lost money on that timeframe, whatever today's signal says.</div>
    <div class="scroll"><table>
    <thead><tr><th>Timeframe</th><th style="text-align:left">Signal</th><th>Entry</th><th>Stop</th><th>Target</th><th>R:R</th><th>Valid until</th><th>Measured (net R)</th><th style="text-align:left">Why</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

$('sym').value = qs('s') || 'NIFTY';
if (qs('tf')) $('tf').value = qs('tf');
run();
