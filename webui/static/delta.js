// Delta trading page. Every change goes to the server with Tiyaa's header; the server re-checks every limit.
let ENV = 'demo', STATE = null, PLAN = null, AUTOC = null;
const LIMS = [['max_risk_usd', 'Max loss per trade, $'], ['max_notional_usd', 'Max size per trade, $'],
  ['max_daily_loss_usd', 'Max loss per day, $'], ['max_trades_per_day', 'Max trades per day'],
  ['max_leverage', 'Max leverage, x'], ['max_open_positions', 'Max open positions']];
const money = (x) => (x == null || isNaN(x)) ? '—' : `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sgn = (x) => x > 0 ? 'up' : x < 0 ? 'down' : 'muted';

async function call(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Tiyaa': '1' },
    body: body ? JSON.stringify({ env: ENV, ...body }) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !j.status && !j.errors) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function render() {
  const s = STATE; if (!s) return;
  const st = s.status[ENV], set = s.settings, lim = set.limits;
  $('envpill').textContent = st.label;
  $('envpill').className = `pill ${ENV === 'live' ? 'down' : ''}`;
  $('kill').style.display = set.kill ? 'none' : '';
  $('resume').style.display = set.kill ? '' : 'none';
  const ban = [];
  if (set.kill) ban.push('Kill switch is ON: no new orders on this account until you press Resume.');
  if (st.locked) ban.push('Live is locked: Tiyaa will not send orders to your live account.');
  if (!st.keys) ban.push(`No ${st.label} API key in backend/.env.`);
  if (s.account_error) ban.push(`Delta: ${s.account_error}`);
  $('banner').innerHTML = ban.map((b) => `<div class="card" style="border-color:#c62828"><b class="down">${esc(b)}</b></div>`).join('');

  const a = s.account;
  if (a) {
    const lossLeft = lim.max_daily_loss_usd + Math.min(0, a.day_pnl);
    $('acct').innerHTML = [
      ['Balance (USD)', money(a.balance)], ['Available', money(a.available)], ['Equity', money(a.equity)],
      ['Today', `<span class="${sgn(a.day_pnl)}">${money(a.day_pnl)}</span>`],
      ['Loss left today', money(Math.max(0, lossLeft))],
      ['Trades today', `${a.trades_today} of ${lim.max_trades_per_day}`]]
      .map(([k, v]) => `<div><div class="note">${k}</div><b class="mono">${v}</b></div>`).join('');
    $('pos').innerHTML = a.positions.length ? a.positions.map((p) => `<div class="row" style="padding:6px 0;border-bottom:1px solid var(--line,#eee);gap:12px;flex-wrap:wrap">
      <b>${esc(p.symbol)}</b><span class="${p.size > 0 ? 'up' : 'down'}">${p.size > 0 ? 'LONG' : 'SHORT'} ${Math.abs(p.size)}</span>
      <span class="note">entry ${fnum(p.entry)} · mark ${fnum(p.mark)} · liquidation ${fnum(+p.liq)}</span>
      <b class="${sgn(p.upnl)}">${money(p.upnl)}</b><span class="spacer"></span>
      <button data-close="${esc(p.symbol)}">Close at market</button></div>`).join('') : '<div class="empty">None.</div>';
    $('orders').innerHTML = a.orders.length ? a.orders.map((o) => `<div class="row" style="padding:4px 0;gap:10px">
      <b>${esc(o.symbol)}</b><span>${esc(o.side)} ${o.size}</span>
      <span class="pill">${esc(String(o.type).replace(/_/g, ' '))}</span>
      <span class="mono">${o.stop ? fnum(+o.stop) : o.limit ? fnum(+o.limit) : ''}</span>
      <span class="note">${esc(o.state)}${o.reduce_only ? ' · closes only' : ''}</span></div>`).join('') : '<div class="empty">None.</div>';
  } else {
    $('acct').innerHTML = '<span class="note">Account not readable.</span>';
  }
  $('upd').textContent = `updated ${timeHM(Date.now())}`;

  if (!$('limits').dataset.done || $('limits').dataset.env !== ENV) {
    $('limits').innerHTML = LIMS.map(([k, n]) => `<label class="muted" style="font-size:12px">${n}<br>
      <input data-lim="${k}" type="number" step="any" value="${lim[k]}" style="width:110px"></label>`).join('');
    $('mkts').innerHTML = s.markets.map((m) => `<label><input type="checkbox" data-mkt="${m}" ${lim.markets.includes(m) ? 'checked' : ''}> ${m}</label>`).join('');
    const sel = $('sym'), cur = sel.value;
    sel.innerHTML = lim.markets.map((m) => `<option>${m}</option>`).join('');
    if (lim.markets.includes(cur)) sel.value = cur;
    if (!$('risk').value) $('risk').value = lim.max_risk_usd;
    $('limits').dataset.done = 1; $('limits').dataset.env = ENV;
  }

  $('log').innerHTML = s.log.length ? s.log.map(logRow).join('') : '<div class="empty">Nothing yet.</div>';
}

function logRow(r) {
  const t = r.t ? r.t.replace('T', ' ').slice(5, 16) + ' UTC' : '';
  let txt = '';
  if (r.event === 'order') {
    const good = r.status === 'placed';
    txt = `<b class="${good ? 'up' : r.status === 'refused' || r.status === 'rejected' || r.status === 'unconfirmed' ? 'down' : 'muted'}">${esc(r.status)}</b>
      ${r.closing ? 'close' : esc(r.side || '')} ${esc(r.symbol || '')} ${r.contracts ? `${r.contracts} contracts` : ''}
      ${r.fill ? `at ${fnum(+r.fill)}` : ''} ${r.stop ? `· stop ${fnum(r.stop)}` : ''} ${r.target ? `· target ${fnum(r.target)}` : ''}
      ${r.risk_usd ? `· risk ${money(r.risk_usd)}` : ''} ${r.pnl_est != null ? `· P&L about ${money(r.pnl_est)}` : ''}
      ${r.stop_on_delta === false ? '<b class="down">· no stop on Delta</b>' : ''}
      <span class="note">${esc(r.source || '')}${r.msg ? ` · ${esc(r.msg)}` : ''}</span>`;
  } else if (r.event === 'kill') {
    txt = `<b class="down">KILL SWITCH</b> <span class="note">orders: ${esc(r.cancel_orders)} · positions: ${esc(r.close_positions)} · left: ${esc(JSON.stringify(r.left))}</span>`;
  } else if (r.event === 'resume') txt = '<b>Resumed</b>';
  else if (r.event === 'limits') txt = `Limits saved <span class="note">${esc(LIMS.map(([k]) => `${k.replace(/_/g, ' ')} ${r.limits[k]}`).join(' · '))}</span>`;
  else if (r.event === 'auto') txt = `Automatic ${esc(r.strategy)} on ${esc(r.market)}: ${r.on ? 'ON' : 'off'}`;
  else if (r.event === 'auto_step') txt = `Auto ${esc(r.strategy)} ${esc(r.market)}: ${esc(r.what)}`;
  else if (r.event === 'auto_error') txt = `<span class="down">Auto ${esc(r.strategy)} ${esc(r.market)} error: ${esc(r.msg)}</span>`;
  else txt = esc(JSON.stringify(r));
  return `<div style="padding:5px 0;border-bottom:1px solid var(--line,#eee)"><span class="mono muted">${t}</span> ${txt}</div>`;
}

async function refresh() {
  try { STATE = await (await fetch(`/delta/api/state?env=${ENV}`)).json(); render(); }
  catch (e) { $('banner').innerHTML = `<div class="card"><b class="down">Tiyaa not reachable: ${esc(e.message)}</b></div>`; }
}

async function showPrice() {
  try {
    const j = await (await fetch(`/delta/api/price/${encodeURIComponent($('sym').value)}?env=${ENV}`)).json();
    $('now').textContent = j.price != null ? `${j.symbol} now ${fnum(j.price)} on ${STATE?.status[ENV].label || ENV} · 1 contract = ${j.contract_value} ${j.symbol.replace(/USD$/, '')}` : (j.error || '');
  } catch (e) { $('now').textContent = ''; }
}

function ticket() {
  return { symbol: $('sym').value, side: $('side').value, stop: $('stop').value, target: $('target').value || null,
    risk_usd: $('risk').value || null };
}
function resetPlan() { PLAN = null; $('place').disabled = true; $('place').textContent = 'Place order'; }

$('check').onclick = async () => {
  resetPlan();
  $('plan').innerHTML = '<span class="note">checking…</span>';
  try {
    const p = await call('POST', '/delta/api/check', ticket());
    const rr = p.reward_usd && p.risk_usd ? (p.reward_usd / p.risk_usd).toFixed(2) : null;
    const facts = p.contracts != null ? `<div class="row" style="gap:16px;flex-wrap:wrap">
      <span>${esc((p.side || '').toUpperCase())} <b>${p.contracts}</b> contracts ${esc(p.symbol)} at about ${fnum(p.price)}</span>
      <span>size ${money(p.notional)}</span><span>loss at stop <b>${money(p.risk_usd)}</b></span>
      ${p.reward_usd ? `<span>gain at target ${money(p.reward_usd)}${rr ? ` (${rr} : 1)` : ''}</span>` : ''}
      <span>fees ${money(p.fees_usd)}</span><span>leverage ${p.leverage}x · margin ${money(p.margin)}</span></div>` : '';
    const errs = (p.errors || []).map((e) => `<div class="down">✗ ${esc(e)}</div>`).join('');
    $('plan').innerHTML = facts + (errs || '<div class="up">✓ Within all your limits.</div>');
    if (p.ok) {
      PLAN = { ...ticket(), stop: p.stop, target: p.target, contracts: p.contracts };
      $('place').disabled = false;
      $('place').textContent = `Place: ${p.side.toUpperCase()} ${p.contracts} ${p.symbol} on ${STATE.status[ENV].label}`;
    }
  } catch (e) { $('plan').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
};
['sym', 'side', 'stop', 'target', 'risk'].forEach((id) => $(id).addEventListener('input', resetPlan));
$('sym').addEventListener('change', showPrice);

$('place').onclick = async () => {
  if (!PLAN) return;
  const body = { ...PLAN, confirm: true }; resetPlan();
  $('plan').innerHTML = '<span class="note">sending to Delta…</span>';
  try {
    const r = await call('POST', '/delta/api/order', body);
    $('plan').innerHTML = r.status === 'placed'
      ? `<div class="up">✓ Placed: ${esc(r.side)} ${r.contracts} ${esc(r.symbol)}${r.fill ? ` filled at ${fnum(r.fill)}` : ''}. ${r.stop_on_delta ? 'Stop-loss confirmed on Delta.' : esc(r.msg || '')}</div>`
      : `<div class="down">✗ ${esc(r.status)}: ${esc(r.msg || '')}</div>`;
  } catch (e) { $('plan').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
  refresh();
};

document.addEventListener('click', async (ev) => {
  const c = ev.target.closest('[data-close]');
  if (c) {
    c.disabled = true; c.textContent = 'closing…';
    try { const r = await call('POST', '/delta/api/close', { symbol: c.dataset.close }); if (r.msg) alertNote(r.msg); }
    catch (e) { alertNote(e.message); }
    refresh();
  }
  const sg = ev.target.closest('[data-sig]');
  if (sg) {
    const [id, action] = sg.dataset.sig.split('|');
    sg.disabled = true;
    try {
      const r = await call('POST', `/delta/api/signals/${id}`, { action, risk_usd: $('risk').value || null });
      if (action === 'place') alertNote(r.status === 'placed' ? `Placed ${r.side} ${r.contracts} ${r.symbol}${r.stop_on_delta ? ', stop confirmed on Delta' : ''}.` : `${r.status}: ${r.msg || r.error || ''}`);
    } catch (e) { alertNote(e.message); }
    loadSignals(); refresh();
  }
  const t = ev.target.closest('[data-auto]');
  if (t) {
    ev.preventDefault();
    const [strategy, market, on] = t.dataset.auto.split('|');
    try { await call('POST', '/delta/api/auto', { strategy, market, on: on === '1', trial: ENV === 'demo', mode: $('mode').value }); await refresh(); loadAuto(); }
    catch (e) { alertNote(e.message); }
  }
});
function alertNote(t) { $('banner').insertAdjacentHTML('afterbegin', `<div class="card"><b>${esc(t)}</b></div>`); }

$('kill').onclick = async () => {
  if (!confirm(`Kill switch on ${STATE.status[ENV].label}: cancel ALL open orders and close ALL positions at market, and block new orders?`)) return;
  $('kill').disabled = true;
  try { const r = await call('POST', '/delta/api/kill', {}); alertNote(`Kill switch: orders ${r.cancel_orders}, positions ${r.close_positions}.`); }
  catch (e) { alertNote(e.message); }
  $('kill').disabled = false; refresh();
};
$('resume').onclick = async () => { await call('POST', '/delta/api/resume', {}); refresh(); };

$('savelim').onclick = async () => {
  const limits = {};
  document.querySelectorAll('[data-lim]').forEach((i) => { limits[i.dataset.lim] = i.value; });
  limits.markets = [...document.querySelectorAll('[data-mkt]')].filter((i) => i.checked).map((i) => i.dataset.mkt);
  try { await call('POST', '/delta/api/limits', { limits }); $('limmsg').innerHTML = '<span class="up">Saved.</span>'; $('limits').dataset.done = ''; }
  catch (e) { $('limmsg').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
  refresh();
};

async function loadAuto() {
  try {
    AUTOC = await (await fetch(`/delta/api/auto?env=${ENV}`)).json();
    const on = AUTOC.auto || {};
    const mk = STATE?.markets || [];
    const rows = AUTOC.candidates.map((c) => {
      const running = Object.keys(on).filter((k) => k.startsWith(`${c.key}|`)).map((k) => k.split('|')[1]);
      const ctl = mk.map((m) => {
        const cf = on[`${c.key}|${m}`];
        if (cf) {
          const lbl = cf.mode === 'alert' ? 'alerts' : cf.trial ? 'trial' : 'auto';
          return `<a href="#" data-auto="${esc(c.key)}|${m}|0" class="up" title="click to turn off"><b>${m} ${lbl}</b></a>`;
        }
        const ok = c.eligible_markets.includes(m);
        const can = ok || ENV === 'demo';
        return can ? `<a href="#" data-auto="${esc(c.key)}|${m}|1" class="${ok ? 'up' : 'note'}" title="${ok ? 'passed the test on this market' : 'not passed: runs as a demo trial or alerts'}">${m}</a>` : `<span class="muted">${m}</span>`;
      }).join(' · ');
      const detail = running.map((m) => {
        const cf = on[`${c.key}|${m}`] || {};
        const last = (STATE?.log || []).find((r) => r.event === 'auto_step' && r.strategy === c.key && r.market === m);
        const err = (STATE?.log || []).find((r) => r.event === 'auto_error' && r.strategy === c.key && r.market === m);
        return `<div class="note" style="margin-left:12px">${m} (${cf.mode === 'alert' ? 'alert me' : cf.trial ? 'automatic, demo trial' : 'automatic'}, ${esc(cf.timeframe || '1h')}): on since ${esc((cf.since || '').replace('T', ' ').slice(0, 16))} UTC
          · last bar checked ${esc((cf.last_bar || 'not yet').replace('T', ' ').slice(0, 16))}${last ? ` · ${esc(last.what)}` : ''}${err && (!last || err.t > last.t) ? ` · <span class="down">error: ${esc(err.msg)}</span>` : ''}</div>`;
      }).join('');
      return `<div style="padding:6px 0;border-bottom:1px solid var(--line,#eee)"><div class="row" style="gap:10px;flex-wrap:wrap">
        <b>${esc(c.name)}</b><span class="pill ${c.eligible ? 'up' : 'muted'}">${esc(c.verdict_text || 'not tested')}</span>
        <span class="spacer"></span>${ctl}</div>${detail}</div>`;
    });
    const nOn = Object.keys(on).length;
    $('auto').innerHTML = `<div class="note" style="margin-bottom:6px">${nOn ? `<b>${nOn} running.</b>` : 'Nothing running.'} Checks every 30 seconds.</div>` + rows.join('');
  } catch (e) { $('auto').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
}

async function loadSignals() {
  try {
    const j = await (await fetch(`/delta/api/signals?env=${ENV}`)).json();
    $('signals').innerHTML = j.items.length ? j.items.map((s) => `<div class="row" style="padding:6px 0;gap:10px;flex-wrap:wrap;border-bottom:1px solid var(--line,#eee)">
      <b>${esc(s.market)}</b><b class="${s.side === 'buy' ? 'up' : 'down'}">${s.side.toUpperCase()}</b>
      <span>stop ${fnum(s.stop)}${s.target ? ` · target ${fnum(s.target)}` : ''}</span><span class="note">from ${esc(s.strategy)} · bar ${esc(s.bar.replace('T', ' ').slice(5, 16))} UTC · price then ${fnum(s.ref_price)} · expires ${timeHM(s.expires * 1000)}</span>
      <span class="spacer"></span><button data-sig="${esc(s.id)}|place">Place (risk ${money(+($('risk').value || STATE?.settings.limits.max_risk_usd || 0))})</button>
      <button class="ghost" data-sig="${esc(s.id)}|dismiss">Dismiss</button></div>`).join('') : '<div class="empty">None.</div>';
  } catch (e) { $('signals').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
}

async function loadTrades() {
  try {
    const j = await (await fetch(`/delta/api/trades?env=${ENV}`)).json();
    if (j.error) { $('results').innerHTML = `<span class="down">${esc(j.error)}</span>`; return; }
    const summ = j.by_source.length ? `<table class="tbl" style="width:100%;font-size:13px"><tr class="note"><th align="left">Opened by</th><th>Trades</th><th>Won</th><th>Net P&L</th><th>Fees</th><th align="left">By market</th></tr>` +
      j.by_source.map((b) => `<tr><td><b>${esc(b.source)}</b></td><td align="center">${b.trades}</td><td align="center">${b.wins}</td>
        <td align="center" class="${sgn(b.pnl)}"><b>${money(b.pnl)}</b></td><td align="center">${money(b.fees)}</td>
        <td class="note">${esc(Object.entries(b.markets).map(([m, x]) => `${m} ${x.trades} (${x.pnl >= 0 ? '+' : ''}${x.pnl.toFixed(2)})`).join(' · '))}</td></tr>`).join('') + '</table>' : '<div class="empty">No complete trades yet.</div>';
    const open = j.open.length ? `<div class="note" style="margin-top:6px">Open now: ${esc(j.open.map((o) => `${o.symbol} ${o.side} (${o.source})`).join(', '))}</div>` : '';
    const list = j.trades.slice(0, 40).map((t) => `<div class="row" style="padding:3px 0;gap:10px;flex-wrap:wrap;border-bottom:1px solid var(--line,#eee)">
      <span class="mono muted">${esc((t.closed || '').replace('T', ' ').slice(5, 16))} UTC</span><b>${esc(t.symbol)}</b>
      <span class="${t.side === 'long' ? 'up' : 'down'}">${t.side} ${t.contracts}</span><span class="mono">${fnum(t.entry)} → ${fnum(t.exit)}</span>
      <b class="${sgn(t.pnl)}">${money(t.pnl)}</b><span class="note">fees ${money(t.fees)} · ${esc(t.source)} · exit: ${esc(t.exit_by || '')}</span></div>`).join('');
    $('results').innerHTML = summ + open + (list ? `<details style="margin-top:8px" open><summary class="note">Every trade (newest first)</summary>${list}</details>` : '');
  } catch (e) { $('results').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
}

async function loadFills() {
  try {
    const j = await (await fetch(`/delta/api/fills?env=${ENV}`)).json();
    if (j.error) { $('fills').innerHTML = `<span class="down">${esc(j.error)}</span>`; return; }
    const fee = j.items.reduce((a, f) => a + f.fee, 0);
    $('fills').innerHTML = j.items.length ? `<div class="note" style="margin-bottom:4px">${j.items.length} fills · fees ${money(fee)}</div>` + j.items.map((f) => `<div class="row" style="padding:4px 0;gap:10px;flex-wrap:wrap;border-bottom:1px solid var(--line,#eee)">
      <span class="mono muted">${esc((f.t || '').replace('T', ' ').slice(5, 16))} UTC</span><b>${esc(f.symbol || '')}</b>
      <span class="${f.side === 'buy' ? 'up' : 'down'}">${esc(f.side)} ${f.size}</span><span class="mono">${fnum(f.price)}</span>
      <span class="note">fee ${money(f.fee)}</span><span class="pill ${String(f.source).startsWith('auto') ? 'up' : ''}">${esc(f.source)}</span></div>`).join('')
      : '<div class="empty">No fills yet.</div>';
  } catch (e) { $('fills').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
}

$('env').onchange = () => { ENV = $('env').value; resetPlan(); $('plan').innerHTML = ''; $('risk').value = ''; refresh().then(() => { showPrice(); loadAuto(); }); loadFills(); loadSignals(); loadTrades(); };
refresh().then(() => { showPrice(); loadAuto(); }); loadFills(); loadSignals(); loadTrades();
setInterval(refresh, 5000);
setInterval(loadSignals, 10000);
setInterval(() => { loadAuto(); loadFills(); loadTrades(); }, 30000);
