// Rendering shared by India Live and F&O: the opening OI brief, the OI-by-strike
// chart and the option chain. Input is the backend's /fno snapshot.
//
// The OI lean is the conventional reading of who added more OI near the money.
// Tiyaa has not measured whether it predicts direction, and the UI says so.

const LEAN = {
  'put-heavy': ['Put writers added more OI', 'up', 'Near the money, put writers added clearly more open interest than call writers. Traders usually read put writing as support under price: a bullish-leaning backdrop.'],
  'call-heavy': ['Call writers added more OI', 'down', 'Near the money, call writers added clearly more open interest than put writers. Traders usually read call writing as a ceiling over price: a bearish-leaning backdrop.'],
  balanced: ['No clear OI lean', 'muted', 'Call and put writers added similar open interest near the money, so OI gives no directional lean. Treat support and resistance as the range.'],
};

function feedLine(d) {
  const when = new Date(d.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return d.live
    ? `<b class="up">LIVE</b> · Groww · ${esc(when)} · session ${esc(d.session || '—')}`
    : `Upstox daily · ${esc(when)} · session ${esc(d.session || '—')}`;
}

function warnings(d) {
  let h = '';
  if (d.groww_error) h += `<div class="warnbox">Groww unavailable (${esc(d.groww_error)}): showing Upstox daily data.</div>`;
  if (d.incomplete) h += `<div class="warnbox">${d.incomplete.failed} of ${d.incomplete.of} contracts could not be fetched, so no lean or max pain is shown. It retries on the next refresh.</div>`;
  return h;
}

function briefHtml(d, { compact = false } = {}) {
  const b = d.brief || {};
  const S = d.summary || {};
  const [title, c, text] = b.lean ? LEAN[b.lean] : ['No lean: incomplete data', 'muted', 'Some contracts could not be fetched; a lean from a chain with holes could point the wrong way.'];
  const ce = Math.max(0, b.near_ce_oi_change || 0), pe = Math.max(0, b.near_pe_oi_change || 0);
  const tot = ce + pe || 1;
  const dist = (k) => d.spot && k != null ? `${fsg(k - d.spot, 0)} pts (${fpct((k - d.spot) / d.spot * 100)})` : '';
  const fut = d.futures?.[0];
  return `
    <div class="lean ${c}">${title}</div>
    ${compact ? '' : `<div class="muted" style="font-size:13px">${text}</div>`}
    <div class="oibar"><div class="c" style="width:${(ce / tot * 100).toFixed(1)}%"></div><div class="p" style="width:${(pe / tot * 100).toFixed(1)}%"></div></div>
    <div class="oilab"><span>calls ${fbigs(b.near_ce_oi_change)}</span><span>OI added · ±5 strikes of ATM</span><span>puts ${fbigs(b.near_pe_oi_change)}</span></div>
    <div class="kv" style="margin-top:12px">
      <span>Spot</span><span class="v">${fnum(d.spot)}</span>
      <span>Resistance (call OI above)</span><span class="v down">${b.resistance ? `${fnum(b.resistance.strike, 0)} · ${fbig(b.resistance.oi)}` : '—'} <span class="muted">${b.resistance ? dist(b.resistance.strike) : ''}</span></span>
      <span>Support (put OI below)</span><span class="v up">${b.support ? `${fnum(b.support.strike, 0)} · ${fbig(b.support.oi)}` : '—'} <span class="muted">${b.support ? dist(b.support.strike) : ''}</span></span>
      <span>PCR near ATM / all</span><span class="v">${b.near_pcr != null ? b.near_pcr.toFixed(2) : '—'} / ${S.pcr != null ? S.pcr.toFixed(2) : '—'}</span>
      <span>Max pain</span><span class="v">${fnum(S.max_pain, 0)}</span>
      <span>Expected move (ATM straddle)</span><span class="v">${S.atm_straddle != null ? `±${fnum(S.atm_straddle)} (±${S.expected_move_pct.toFixed(2)}%) by ${esc(d.expiry)}` : '—'}</span>
      <span>ATM IV</span><span class="v">${S.atm_iv != null ? S.atm_iv.toFixed(1) + '%' : '—'}</span>
      ${fut ? `<span>Near future ${esc(fut.expiry.slice(5))}</span><span class="v">${fnum(fut.ltp)} <span class="${/long build|short cov/.test(fut.buildup || '') ? 'up' : fut.buildup ? 'down' : 'muted'}">${esc(fut.buildup || '—')}</span></span>` : ''}
    </div>`;
}

const BRIEF_CAVEAT = 'How traders conventionally read OI, not a measured edge: Tiyaa has not tested whether this lean predicts the day. Before 09:15 it reflects the previous session; during the day it updates live.';

// OI (or OI change) by strike: calls red, puts green, spot and max pain marked.
function drawOIChart(canvas, d, mode = 'oi') {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, W, H);
  const f = mode === 'oi' ? 'oi' : 'oi_change';
  const rows = d.chain;
  const vals = rows.flatMap((r) => [r.CE?.[f] || 0, r.PE?.[f] || 0]);
  const max = Math.max(1, ...vals.map(Math.abs));
  const neg = vals.some((v) => v < 0);
  const pad = { l: 46, r: 8, t: 16, b: 34 };
  const cw = (W - pad.l - pad.r) / rows.length;
  const zero = neg ? pad.t + (H - pad.t - pad.b) / 2 : H - pad.b;
  const scale = neg ? (H - pad.t - pad.b) / 2 / max : (H - pad.t - pad.b) / max;
  g.font = '10px ui-monospace, Menlo, monospace';
  g.fillStyle = '#8b97b0';
  g.strokeStyle = '#243049';
  g.beginPath(); g.moveTo(pad.l, zero); g.lineTo(W - pad.r, zero); g.stroke();
  g.textAlign = 'right';
  g.fillText(fbig(max), pad.l - 6, (neg ? zero - max * scale : pad.t) + 4);
  if (neg) g.fillText(fbig(-max), pad.l - 6, zero + max * scale);
  const bw = Math.max(2, cw * 0.36);
  rows.forEach((r, i) => {
    const x = pad.l + i * cw + cw / 2;
    [['CE', '#ef4444', -bw - 1], ['PE', '#22c55e', 1]].forEach(([t, col, off]) => {
      const v = r[t]?.[f] || 0;
      g.fillStyle = col;
      const h = v * scale;
      g.fillRect(x + off, v >= 0 ? zero - h : zero, bw, Math.abs(h));
    });
    const every = Math.ceil(rows.length / 12);
    if (i % every === 0) { g.fillStyle = '#8b97b0'; g.textAlign = 'center'; g.fillText(fnum(r.strike, 0), x, H - pad.b + 14); }
  });
  const xAt = (k) => {
    const ks = rows.map((r) => r.strike);
    const step = ks.length > 1 ? ks[1] - ks[0] : 1;
    return pad.l + ((k - ks[0]) / step) * cw + cw / 2;
  };
  if (d.spot) {
    const x = xAt(d.spot);
    g.strokeStyle = '#60a5fa'; g.setLineDash([4, 3]);
    g.beginPath(); g.moveTo(x, pad.t); g.lineTo(x, H - pad.b); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#60a5fa'; g.textAlign = 'center'; g.fillText(`spot ${fnum(d.spot, 0)}`, x, pad.t - 4);
  }
  if (d.summary?.max_pain != null) {
    const x = xAt(d.summary.max_pain);
    g.fillStyle = '#f59e0b'; g.textAlign = 'center'; g.fillText(`max pain ${fnum(d.summary.max_pain, 0)}`, x, H - 6);
  }
}

function chainHtml(d) {
  const maxOI = Math.max(1, ...d.chain.flatMap((r) => [r.CE?.oi || 0, r.PE?.oi || 0]));
  const cell = (q, side, itm) => {
    const ic = itm ? ' itm' : '';
    if (!q) return `<td class="muted${ic}" colspan="6">—</td>`;
    const parts = {
      oi: `<td class="oi ${side}${ic}"><i style="width:${(q.oi / maxOI * 100).toFixed(1)}%"></i><span>${fbig(q.oi)}</span></td>`,
      oic: `<td class="${cls(q.oi_change)}${ic}">${fbigs(q.oi_change)}</td>`,
      vol: `<td class="${ic}">${fbig(q.volume)}</td>`,
      iv: `<td class="${ic}">${q.iv != null ? q.iv.toFixed(1) : '—'}</td>`,
      ltp: `<td class="${ic}"><b>${fnum(q.ltp)}</b></td>`,
      chg: `<td class="${cls(q.change)}${ic}">${fsg(q.change)}</td>`,
    };
    const order = side === 'ce' ? ['oi', 'oic', 'vol', 'iv', 'ltp', 'chg'] : ['chg', 'ltp', 'iv', 'vol', 'oic', 'oi'];
    return order.map((k) => parts[k]).join('');
  };
  let spotDone = false;
  const rows = d.chain.map((r) => {
    let pre = '';
    if (!spotDone && d.spot != null && r.strike > d.spot) { pre = `<tr class="spot"><td colspan="13" title="spot ${fnum(d.spot)}"></td></tr>`; spotDone = true; }
    return pre + `<tr class="${r.strike === d.atm ? 'atm' : ''}">${cell(r.CE, 'ce', r.strike < d.spot)}<td class="k">${fnum(r.strike, 0)}</td>${cell(r.PE, 'pe', r.strike > d.spot)}</tr>`;
  }).join('');
  return `<div class="scroll"><table>
    <thead><tr><th colspan="6" style="text-align:center">Calls</th><th></th><th colspan="6" style="text-align:center">Puts</th></tr>
    <tr><th>OI</th><th>OI chg</th><th>Vol</th><th>IV</th><th>LTP</th><th>Chg</th><th style="text-align:center">Strike</th><th>Chg</th><th>LTP</th><th>IV</th><th>Vol</th><th>OI chg</th><th>OI</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}
