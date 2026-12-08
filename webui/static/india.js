// India Live: index quotes + one OI brief per F&O index.
const INDICES = [
  ['NIFTY', 'Nifty 50'], ['BANKNIFTY', 'Nifty Bank'], ['SENSEX', 'Sensex'],
  ['FINNIFTY', 'Nifty Financial'], ['INDIAVIX', 'India VIX'],
];
const BRIEFS = ['NIFTY', 'BANKNIFTY', 'SENSEX', 'FINNIFTY'];

$('caveat').textContent = BRIEF_CAVEAT;
$('quotes').innerHTML = INDICES.map(([s, n]) => `<div class="card q" id="q-${s}">
  <div class="name"><span>${esc(n)}</span><a href="/analyze?s=${s}" class="muted" style="font-size:12px">analyze →</a></div>
  <div class="px muted">…</div></div>`).join('');
$('briefs').innerHTML = BRIEFS.map((s) => `<div class="card" id="b-${s}">
  <div class="row"><h2 style="margin:0">${s}</h2><span class="spacer"></span><a href="/fno?s=${s}" style="font-size:12px">option chain →</a></div>
  <div class="empty"><span class="spin"></span>Loading OI…</div></div>`).join('');

// Quotes: Groww live quote when configured, else the last completed 1m bar.
async function quoteFor(s) {
  const r = await api(`quote/${s}`);
  if (r.ok && r.data?.available) return { ...r.data, live: true };
  const c = await api(`market-data/${s}?timeframe=1d&limit=2`);
  const bars = c.data?.data || [];
  const last = bars.at(-1), prev = bars.at(-2);
  if (!last) return { error: errText(c) };
  return { ltp: last.close, change: prev ? last.close - prev.close : null,
    change_pct: prev ? (last.close - prev.close) / prev.close * 100 : null,
    low: last.low, high: last.high, prev_close: prev?.close, live: false, source: c.data.source };
}

async function loadQuotes() {
  for (const [s] of INDICES) {
    const el = $(`q-${s}`);
    const q = await quoteFor(s);
    const head = el.querySelector('.name').outerHTML;
    if (q.error) { el.innerHTML = `${head}<div class="note">${esc(q.error)}</div>`; continue; }
    const pos = q.high > q.low ? (q.ltp - q.low) / (q.high - q.low) * 100 : 50;
    el.innerHTML = `${head}
      <div class="px">${fnum(q.ltp)}</div>
      <div class="chg ${cls(q.change)}">${fsg(q.change)} (${fpct(q.change_pct)})</div>
      <div class="range"><div class="bar"><i style="left:calc(${Math.max(0, Math.min(100, pos)).toFixed(1)}% - 1px)"></i></div>
        <div class="lab"><span>${fnum(q.low)}</span><span>day</span><span>${fnum(q.high)}</span></div></div>
      <div class="note">${q.live ? '<b class="up">LIVE</b> Groww' : `daily bar · ${esc(q.source || '')}`}
        ${q.prev_close ? ` · prev close ${fnum(q.prev_close)}` : ''}
        ${q.week_52_high ? ` · 52w ${fnum(q.week_52_low, 0)}–${fnum(q.week_52_high, 0)}` : ''}</div>`;
  }
}

async function loadBriefs() {
  // One at a time: each snapshot is several upstream requests.
  for (const s of BRIEFS) {
    const el = $(`b-${s}`);
    const head = el.querySelector('.row').outerHTML;
    const r = await api(`fno/${s}?strikes=10`);
    const d = r.data;
    if (!r.ok || !d?.available) { el.innerHTML = `${head}<div class="errbox" style="margin-top:10px">${esc(errText(r))}</div>`; continue; }
    el.innerHTML = `${head}<div class="muted" style="font-size:12px;margin:2px 0 8px">${feedLine(d)} · expiry ${esc(d.expiry)} (${d.days_to_expiry}d)</div>
      ${warnings(d)}${briefHtml(d)}`;
  }
}

loadQuotes(); every(5_000, loadQuotes);
loadBriefs(); every(60_000, loadBriefs);
