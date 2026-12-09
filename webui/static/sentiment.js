// Market sentiment: each reading with its direction, the lean (a count, not a
// forecast), the range to trade, and how the lean has actually scored.
const SENT_WORD = { bullish: 'Leaning bullish', bearish: 'Leaning bearish', mixed: 'Mixed' };
const SENT_CLS = { bullish: 'up', bearish: 'down', mixed: 'warn', neutral: 'muted', 'n/a': 'muted' };
const SENT_ARROW = { bullish: '▲', bearish: '▼', neutral: '–', 'n/a': '·' };

async function sentGet(sym) {
  try {
    const r = await fetch(`/sentiment/api/${encodeURIComponent(sym)}`);
    const d = await r.json();
    return r.ok ? d : { error: d.error || `HTTP ${r.status}` };
  } catch (e) { return { error: e.message }; }
}

// One-line strip for the F&O and Analyze pages.
async function loadSentimentStrip(el, sym) {
  if (!el) return;
  el.innerHTML = `<div class="sentstrip muted"><span class="spin"></span> Reading sentiment for ${esc(sym)}…</div>`;
  const d = await sentGet(sym);
  if (d.error) { el.innerHTML = `<div class="sentstrip muted">Sentiment unavailable: ${esc(d.error)}</div>`; return; }
  const p = d.range.play, x = d.range.expected;
  el.innerHTML = `<div class="sentstrip">
    <b class="${SENT_CLS[d.lean]}">${SENT_WORD[d.lean]}</b>
    <span class="muted">${d.counts.bullish}▲ ${d.counts.bearish}▼ ${d.counts.neutral}–</span>
    ${p ? `<span>· Range to trade <b class="mono">${fnum(p.low)}–${fnum(p.high)}</b> <span class="muted">(${esc(p.low_source)} to ${esc(p.high_source)}; price ${esc(p.where)})</span></span>` : ''}
    ${x ? `<span>· Expected day <span class="mono">${fnum(x.low)}–${fnum(x.high)}</span> <span class="muted">(${esc(x.source)})</span></span>` : ''}
    <span class="spacer"></span><a href="/sentiment?s=${encodeURIComponent(sym)}">full view →</a></div>`;
}

// ---------------- the Sentiment page ----------------
function sentimentPage() {
  const CH = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX', 'NSE:RELIANCE', 'NSE:HDFCBANK', 'CRUDEOIL', 'BTCUSD', 'ETHUSD', 'XAUUSD', 'EURUSD'];
  let stop = null, my = 0;
  $('chips').innerHTML = CH.map((s) => `<span class="chip" data-s="${s}">${s}</span>`).join('');
  $('chips').onclick = (e) => { const s = e.target.dataset?.s; if (s) { $('sym').value = s; go(); } };
  $('f').onsubmit = (e) => { e.preventDefault(); go(); };

  async function go() {
    const s = $('sym').value.trim().toUpperCase();
    if (!s) return;
    history.replaceState(null, '', `?s=${encodeURIComponent(s)}`);
    if (stop) stop();
    $('out').innerHTML = `<div class="card empty"><span class="spin"></span>Reading ${esc(s)}: option chain, futures, VIX, intraday and trend…</div>`;
    const t = ++my;
    await refresh(s, t, true);
    stop = every(60_000, () => refresh(s, t, false));
  }

  async function refresh(s, t, first) {
    const [d, st] = await Promise.all([sentGet(s), fetch(`/sentiment/api/${encodeURIComponent(s)}/stats`).then((r) => r.json()).catch(() => null)]);
    if (t !== my) return;
    if (d.error) { if (first) $('out').innerHTML = `<div class="errbox">${esc(d.error)}</div>`; return; }
    $('out').innerHTML = render(d, st);
  }

  const pct = (x) => x?.n ? `${x.pct}% of ${x.n}` : 'not yet measured';

  function render(d, st) {
    const R = d.range, x = R.expected, p = R.play;
    const sess = d.indian ? { open: 'NSE open', 'pre-open': 'NSE pre-open', closed: 'NSE closed · last session' }[d.session] : d.mcx ? 'MCX' : '24h market';
    const leanN = st?.lean;
    const measured = leanN?.n
      ? `On your record the lean matched the next hour's direction <b>${leanN.hits} of ${leanN.n} times (${leanN.pct}%)</b>. 50% is a coin flip${leanN.n < 30 ? '; under 30 cases this is still noise' : ''}.`
      : `Not measured yet: every reading is logged while the market is open and scored an hour later. Results appear here once there are some.`;
    const head = `<div class="card"><div class="row" style="align-items:flex-end;gap:28px">
        <div><h1 style="margin:0">${esc(d.canonical || d.symbol)}</h1>
          <div class="muted" style="font-size:12px">${esc(sess)}${d.fno ? ` · F&amp;O expiry ${esc(d.expiry)}${d.live && d.session === 'open' ? ' · live' : ''}` : ' · price readings only (no F&amp;O data for this instrument)'} · updated ${timeHM(d.at)}</div></div>
        <div><div class="mono" style="font-size:26px;font-weight:600">${fnum(d.spot)}</div>
          ${R.prev_close ? `<div class="mono ${cls(d.spot - R.prev_close)}" style="font-size:13px">${fpct((d.spot / R.prev_close - 1) * 100)} vs previous close</div>` : ''}</div>
        <div><div class="lean ${SENT_CLS[d.lean]}" style="margin:0">${SENT_WORD[d.lean]}</div>
          <div class="muted" style="font-size:12px">${d.counts.bullish} bullish · ${d.counts.bearish} bearish · ${d.counts.neutral} neutral readings</div></div>
      </div>
      <div class="warnbox" style="margin-top:12px">The lean is a <b>count</b> of the readings below, not a forecast. ${measured}</div></div>`;

    // range bar
    let bar = '';
    if (x && p) {
      const lo = Math.min(x.low, p.low, d.spot, R.day_low ?? Infinity), hi = Math.max(x.high, p.high, d.spot, R.day_high ?? -Infinity);
      const pos = (v) => ((v - lo) / (hi - lo) * 100).toFixed(2);
      const mk = (v, label, c) => v == null ? '' : `<i class="rmark ${c}" style="left:${pos(v)}%" title="${esc(label)} ${fnum(v)}"></i>`;
      bar = `<div class="rbar">
        <div class="rexp" style="left:${pos(x.low)}%;width:${(pos(x.high) - pos(x.low)).toFixed(2)}%"></div>
        <div class="rplay" style="left:${pos(p.low)}%;width:${(pos(p.high) - pos(p.low)).toFixed(2)}%"></div>
        ${R.day_low != null ? `<div class="rday" style="left:${pos(R.day_low)}%;width:${(pos(R.day_high) - pos(R.day_low)).toFixed(2)}%"></div>` : ''}
        ${mk(R.vwap, 'VWAP', 'vw')}${mk(d.spot, 'Price', 'px')}
      </div>
      <div class="rlab"><span>${fnum(lo)}</span><span>${fnum(hi)}</span></div>
      <div class="muted" style="font-size:11px;margin-top:4px"><span class="lg exp"></span> expected day range &nbsp;<span class="lg play"></span> range to trade &nbsp;<span class="lg day"></span> today so far &nbsp;<span class="lg px"></span> price${R.vwap ? ' &nbsp;<span class="lg vw"></span> VWAP' : ''}</div>`;
    }
    const rng = `<div class="card"><h3>Range to trade</h3>
      ${p ? `<div class="mono" style="font-size:22px;font-weight:600">${fnum(p.low)} – ${fnum(p.high)}</div>
        <div class="muted" style="font-size:12px;margin-bottom:10px">${esc(p.low_source)} to ${esc(p.high_source)} · price ${fnum(d.spot)} is <b>${esc(p.where)}</b></div>` : '<div class="muted">Not enough levels to define one.</div>'}
      ${bar}
      <div class="kv" style="margin-top:12px">
        ${x ? `<span>Expected day range (${esc(x.source)})</span><span class="v">${fnum(x.low)} – ${fnum(x.high)} <span class="muted">±${x.pct.toFixed(2)}% from ${fnum(x.anchor)}</span></span>` : ''}
        ${R.moves.slice(1).map((m) => `<span class="muted">cross-check: ${esc(m.source)}</span><span class="v muted">±${m.pct.toFixed(2)}%</span>`).join('')}
        ${R.walls ? `<span>Put-OI wall (support)</span><span class="v up">${fnum(R.walls.support)}</span>
          <span>Call-OI wall (resistance)</span><span class="v down">${fnum(R.walls.resistance)}</span>
          <span>Max pain</span><span class="v">${fnum(R.walls.max_pain)}</span>` : ''}
        ${R.opening_range ? `<span>Opening range</span><span class="v">${fnum(R.opening_range.low)} – ${fnum(R.opening_range.high)}</span>` : ''}
        ${R.day_low != null ? `<span>Today so far</span><span class="v">${fnum(R.day_low)} – ${fnum(R.day_high)}</span>` : ''}
        ${R.vwap ? `<span>VWAP</span><span class="v">${fnum(R.vwap)}</span>` : ''}
        ${R.supports.length ? `<span>1h supports below</span><span class="v up">${R.supports.map((v) => fnum(v)).join(' · ')}</span>` : ''}
        ${R.resistances.length ? `<span>1h resistances above</span><span class="v down">${R.resistances.map((v) => fnum(v)).join(' · ')}</span>` : ''}
      </div>
      <p class="note">The expected day range is what the market is pricing (ATM straddle per day, cross-checked with VIX), or ¾ of the daily ATR where there are no options.
        ${st?.range?.n ? `On your record the day stayed inside it on <b>${st.range.inside} of ${st.range.n} days (${st.range.pct}%)</b>.` : 'How often the day stays inside it is measured from your log once days complete.'}</p></div>`;

    const rows = d.readings.map((r) => {
      const m = st?.readings?.[r.key];
      return `<tr><td class="txt">${esc(r.name)}</td>
        <td class="txt"><b class="${SENT_CLS[r.direction]}">${SENT_ARROW[r.direction]} ${esc(r.direction)}</b></td>
        <td class="txt mono" style="font-size:12px">${esc(r.value)}</td>
        <td class="txt muted" style="font-size:12px;max-width:360px;white-space:normal">${esc(r.how)}</td>
        <td class="${m?.n >= 30 ? (m.pct > 55 ? 'up' : m.pct < 45 ? 'down' : '') : 'muted'}" title="How often this reading's direction matched the next hour">${m?.n ? `${m.pct}% <span class="muted" style="font-size:11px">of ${m.n}</span>` : '—'}</td></tr>`;
    }).join('');
    const reads = `<div class="card section"><h3>Readings</h3><div class="scroll"><table>
      <thead><tr><th style="text-align:left">Reading</th><th style="text-align:left">Direction</th><th style="text-align:left">Now</th><th style="text-align:left">How it is read</th><th title="How often this reading's direction matched the next hour">Right next hour</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      <p class="note">"How it is read" is the conventional interpretation, not a tested rule. The last column is your own record: ${st?.snapshots ? `${st.snapshots} snapshots logged since ${new Date(st.since).toLocaleDateString()}${st.pending ? `, ${st.pending} waiting for their hour to pass` : ''}` : 'nothing logged yet'}. A reading needs about 30 scored cases before its percentage means much.</p></div>`;
    return `${head}<div class="grid section" style="grid-template-columns:1fr">${rng}</div>${reads}`;
  }

  $('sym').value = qs('s') || 'NIFTY';
  go();
}
