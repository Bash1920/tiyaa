// F&O page: brief, tiles, futures, OI chart and option chain for one underlying.
const UNDS = ['NIFTY', 'BANKNIFTY', 'SENSEX', 'FINNIFTY', 'MIDCPNIFTY'];
let current = null;     // last snapshot
let oiMode = 'oi';
let stopRefresh = null;

$('unds').innerHTML = UNDS.map((s) => `<span class="chip" data-s="${s}">${s}</span>`).join('');
$('unds').onclick = (e) => { const s = e.target.dataset?.s; if (s) { $('sym').value = s; $('exp').value = ''; load(); } };
$('f').onsubmit = (e) => { e.preventDefault(); load(); };
$('exp').onchange = () => load();
$('str').onchange = () => load();

async function load(quiet = false) {
  const s = $('sym').value.trim().toUpperCase();
  if (!s) return;
  history.replaceState(null, '', `?s=${encodeURIComponent(s)}`);
  if (!quiet) $('out').innerHTML = `<div class="empty"><span class="spin"></span>Loading ${esc(s)} futures and option chain…</div>`;
  const exp = $('exp').value;
  const r = await api(`fno/${encodeURIComponent(s)}?strikes=${$('str').value}${exp ? `&expiry=${exp}` : ''}`);
  const d = r.data;
  if (!r.ok || !d?.available) {
    $('out').innerHTML = `<div class="errbox">${esc(d?.reason || errText(r))}${r.status === 404 || d?.reason ? ' · F&amp;O covers NSE/BSE index and stock derivatives (e.g. NIFTY, NSE:RELIANCE).' : ''}</div>`;
    return;
  }
  current = d;
  render(d);
  if (!quiet || Date.now() - (window._sentAt || 0) > 60_000) { window._sentAt = Date.now(); loadSentimentStrip($('sentstrip'), s); }
  if (stopRefresh) stopRefresh();
  stopRefresh = d.live ? every(30_000, () => load(true)) : null;
}

function render(d) {
  // Keep the "nearest" choice so switching underlying resets the expiry.
  const picked = $('exp').value;
  $('exp').innerHTML = `<option value="">nearest expiry</option>` +
    d.expiries.slice(0, 12).map((e) => `<option value="${e}">${e}</option>`).join('');
  $('exp').value = picked && d.expiries.includes(picked) ? picked : '';
  $('feedline').innerHTML = `${feedLine(d)}${d.live ? ' · refreshes every 30 s' : ''}`;

  const S = d.summary;
  const tile = (k, v, s = '', c = '') => `<div class="tile"><div class="k">${k}</div><div class="v ${c}">${v}</div><div class="s">${s}</div></div>`;
  const near = d.futures[0];
  const tiles = [
    tile('Spot', fnum(d.spot), d.underlying),
    near ? tile(`Future ${near.expiry.slice(5)}`, fnum(near.ltp), `basis ${fsg(near.basis)} (${fpct(near.basis_pct)})`) : '',
    tile('PCR (OI)', S.pcr != null ? S.pcr.toFixed(2) : '—', `puts ${fbig(S.pe_oi)} / calls ${fbig(S.ce_oi)}`),
    tile('Max pain', fnum(S.max_pain, 0), d.spot && S.max_pain != null ? `${fsg(S.max_pain - d.spot, 0)} from spot` : ''),
    tile('Call OI wall', S.ce_wall ? fnum(S.ce_wall.strike, 0) : '—', S.ce_wall ? `${fbig(S.ce_wall.oi)} OI` : '', 'down'),
    tile('Put OI wall', S.pe_wall ? fnum(S.pe_wall.strike, 0) : '—', S.pe_wall ? `${fbig(S.pe_wall.oi)} OI` : '', 'up'),
    tile('ATM IV', S.atm_iv != null ? S.atm_iv.toFixed(1) + '%' : '—', `ATM ${fnum(d.atm, 0)}`),
    tile('Expected move', S.atm_straddle != null ? `±${fnum(S.atm_straddle)}` : '—', S.expected_move_pct != null ? `±${S.expected_move_pct.toFixed(2)}% by ${d.expiry.slice(5)}` : ''),
    tile('Lot · expiry', `${d.lot}`, `${d.days_to_expiry}d to ${d.expiry}`),
  ].join('');

  const futRows = d.futures.map((f) => `<tr><td>${esc(f.expiry)}</td><td>${fnum(f.ltp)}</td>
    <td class="${cls(f.change)}">${fsg(f.change)} <span class="muted">${fpct(f.change_pct)}</span></td>
    <td>${fsg(f.basis)}</td><td>${fbig(f.oi)}</td><td class="${cls(f.oi_change)}">${fbigs(f.oi_change)}</td>
    <td class="txt ${/long build|short cov/.test(f.buildup || '') ? 'up' : f.buildup ? 'down' : 'muted'}">${esc(f.buildup || '—')}</td>
    <td>${fbig(f.volume)}</td><td class="muted">${f.days_to_expiry}d</td></tr>`).join('');

  $('out').innerHTML = `
    ${warnings(d)}
    <div class="grid" style="grid-template-columns:minmax(340px,1fr) 2fr">
      <div class="card"><h3>Opening OI brief · ${esc(d.expiry)}</h3>${briefHtml(d)}<p class="note">${BRIEF_CAVEAT}</p></div>
      <div class="card">
        <div class="row"><h3 style="margin:0">Call vs put OI by strike</h3><span class="spacer"></span>
          <button type="button" class="ghost ${oiMode === 'oi' ? 'on' : ''}" data-m="oi">Open interest</button>
          <button type="button" class="ghost ${oiMode === 'chg' ? 'on' : ''}" data-m="chg">Change in OI</button></div>
        <canvas class="oichart" id="oic" style="height:300px;margin-top:8px"></canvas>
        <div class="tiles" style="margin-top:12px">${tiles}</div>
      </div>
    </div>
    <div class="card section"><h3>Futures</h3><div class="scroll"><table>
      <thead><tr><th>Expiry</th><th>LTP</th><th>Change</th><th>Basis</th><th>OI</th><th>OI chg</th><th style="text-align:left">Build-up</th><th>Volume</th><th></th></tr></thead>
      <tbody>${futRows}</tbody></table></div></div>
    <div class="card section"><h3>Option chain · ${esc(d.expiry)} · OI change ${esc(d.oi_change_basis || '')}</h3>${chainHtml(d)}</div>`;
  drawOIChart($('oic'), d, oiMode);
  document.querySelectorAll('[data-m]').forEach((b) => b.onclick = () => {
    oiMode = b.dataset.m;
    document.querySelectorAll('[data-m]').forEach((x) => x.classList.toggle('on', x.dataset.m === oiMode));
    drawOIChart($('oic'), d, oiMode);
  });
}

window.addEventListener('resize', () => { if (current && $('oic')) drawOIChart($('oic'), current, oiMode); });
$('sym').value = qs('s') || 'NIFTY';
load();
