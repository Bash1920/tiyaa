const $ = (id) => document.getElementById(id);

function fmt(v) {
  return v == null ? '–' : (+v >= 1000 ? (+v).toFixed(2) : (+v).toPrecision(5));
}

// Chrome stops the MV3 service worker after ~30s idle and restarts it when a
// message arrives. That restart is not instant, so the first sendMessage after
// a quiet spell can reject before the worker is listening. Without a retry that
// looks like a broken extension, and reloading only "fixes" it because a fresh
// worker happens to be awake.
//
// Only pre-flight failures are retried — the ones whose text says the message
// never reached a listener. "Port closed" is deliberately NOT retried: the
// worker may have already started the request, and retrying would run it twice.
// Not included: "Extension context invalidated" — that means THIS page's context
// is dead (the extension was reloaded under it), so retrying cannot succeed and
// would only delay a clear error.
const WAKING_UP = /Could not establish connection|Receiving end does not exist/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(msg, { tries = 3, timeoutMs = 60000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const res = await Promise.race([
        chrome.runtime.sendMessage(msg),
        // A worker killed mid-request never calls sendResponse, and the promise
        // then hangs for ever. Fail loudly instead of spinning silently.
        sleep(timeoutMs).then(() => { throw new Error('backend timed out'); }),
      ]);
      if (!res?.ok) throw new Error(res?.error || 'no response');
      return res.data;
    } catch (e) {
      lastErr = e;
      if (attempt === tries - 1 || !WAKING_UP.test(e.message || '')) throw e;
      await sleep(200 * (attempt + 1)); // give the worker time to come up
    }
  }
  throw lastErr;
}

async function analyze() {
  const symbol = $('symbol').value.trim().toUpperCase();
  if (!symbol) return;
  $('go').disabled = true;
  $('go').textContent = '…';
  $('err').classList.add('hidden');
  try {
    const sig = await send({ action: 'analyze', symbol, timeframe: $('tf').value });
    $('result').classList.remove('hidden');
    $('side').textContent = sig.signal;
    $('side').className = `side ${sig.signal}`;
    $('conf').textContent = `${sig.confidence}% · ${sig.symbol} ${sig.timeframe}`;
    $('entry').textContent = fmt(sig.entry_price);
    $('target').textContent = fmt(sig.target_price);
    $('stop').textContent = fmt(sig.stop_loss);
    $('rr').textContent = sig.risk_reward_ratio != null
    ? `${sig.risk_reward_ratio} · ${sig.exit_profile || '?'}` : '–';
    $('rsi').textContent = sig.indicators?.rsi ?? '–';
    $('reason').textContent = sig.reason || '';
    renderTiming(sig);
    renderIntegrity(sig.integrity);
    renderTrend(sig.trend_panel);
    renderConfirmation(sig.confirmation);
    await chrome.storage.local.set({ lastSymbol: symbol, lastTf: $('tf').value });
    loadHistory(symbol);
  } catch (e) {
    $('err').textContent = e.message;
    $('err').classList.remove('hidden');
  } finally {
    $('go').disabled = false;
    $('go').textContent = 'Analyze';
  }
}

async function loadHistory(symbol) {
  try {
    const signals = await send({ action: 'signals', symbol, limit: 8 });
    if (!signals.length) return;
    $('hist').classList.remove('hidden');
    $('histList').innerHTML = '';
    for (const s of signals) {
      const div = document.createElement('div');
      div.className = 'hist-item';
      const t = (s.created_at || '').replace('T', ' ').slice(5, 16);
      const oc = s.outcome && s.outcome !== 'untracked'
        ? `<span class="badge b-${s.outcome}">${s.outcome}</span>` : '';
      div.innerHTML = `<span class="${s.signal_type}">${s.signal_type}</span>` +
        `<span>${fmt(s.entry_price)}</span><span>${s.confidence ?? '–'}%</span>${oc}<span>${t}</span>`;
      $('histList').appendChild(div);
    }
  } catch { /* history is optional */ }
}

// Trend setup. Shows every read the engine computed — the checklist uses only
// the MA cross, which is what made a BUY look like it was fighting the chart.
//
// The agree-count is printed WITHOUT a confidence framing on purpose: measured
// across 3047 signals it has no relationship to the outcome (r = -0.0009), so a
// prominent "4 of 5" would manufacture certainty the data does not support.
// Reads marked `inv` measured INVERTED on that sample — agreeing with them did
// worse — so a green "agrees" beside those is not a good sign.
function renderTrend(t) {
  const box = document.getElementById('trend');
  if (!t || !Array.isArray(t.reads) || !t.reads.length) {
    if (box) box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const AR = { up: '\u25B2', down: '\u25BC', unknown: '\u2013' };
  const CO = { up: '#22c55e', down: '#ef4444', unknown: '#6b7280' };
  $('tReads').innerHTML = t.reads.map((r) => {
    const vs = r.agrees === true ? '<span style="color:#22c55e">agrees</span>'
             : r.agrees === false ? '<span style="color:#ef4444">against</span>'
             : '<span style="color:#6b7280">\u2013</span>';
    return '<div class="row" style="align-items:baseline">'
      + `<span style="color:${CO[r.direction]};font-weight:700;min-width:52px">`
      + `${AR[r.direction]} ${r.direction === 'unknown' ? '' : r.direction}</span>`
      + `<span style="flex:1;font-size:11px">${r.label.replace(/ \(.*\)/, '')}`
      + `${r.inverted ? ' <span style="color:#fbbf24;font-size:9px">inv</span>' : ''}`
      + `<div style="color:#6b7280;font-size:9px">${r.detail}</div></span>`
      + `<span style="font-size:10px">${vs}</span></div>`;
  }).join('');
  const c = t.consensus || {};
  // Join only the parts that exist — a HOLD has no agree-count, and
  // unconditionally appending the separator left a dangling "·".
  const bits = [];
  if (t.regime && t.regime.state) {
    bits.push(`regime: ${t.regime.state}`
      + (t.regime.adx != null ? ` (ADX ${t.regime.adx})` : ''));
  }
  if (c.of) {
    bits.push(`${c.agree}/${c.of} agree — <span style="color:#fbbf24">not a confidence score</span>`);
  }
  $('tFoot').innerHTML = bits.join(' \u00b7 ')
    + (t.disagreement
        ? '<div style="margin-top:3px">The reads disagree. This engine is mean-reverting, so it often trades against the slower reads.</div>'
        : '');
}

function renderIntegrity(ig) {
  const el = $('integrity');
  if (!el) return;
  el.classList.remove('hidden');
  if (!ig) { el.className = 'integ warning'; el.innerHTML = '<b>\u26A0 Integrity monitor did not run</b>'; return; }
  const bad = (ig.issues || []).filter((i) => i.severity !== 'info');
  if (!bad.length) {
    // Always show the result so the monitor is visibly working.
    el.className = 'integ okstate';
    el.innerHTML = '<b>\u2713 Integrity: all checks passed</b>';
    return;
  }
  el.className = 'integ ' + ig.status;
  const head = ig.status === 'critical' ? '\u26A0 Do not act on this signal' : '\u26A0 Degraded signal';
  el.innerHTML = `<b>${head}</b><ul>` + bad.map((i) => `<li>${i.message}</li>`).join('') + '</ul>';
}

const VERDICT = {
  take: { cls: 'v-high', txt: '🟢 TAKE', sub: 'conditions align' },
  consider: { cls: 'v-moderate', txt: '🟡 CONSIDER', sub: 'mixed signals' },
  skip: { cls: 'v-weak', txt: '⚪ SKIP', sub: 'weak setup' },
  'no-setup': { cls: 'v-noSetup', txt: 'NO SETUP (HOLD)', sub: '' },
};
function renderConfirmation(c) {
  const card = $('confirm');
  if (!c) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  const v = VERDICT[c.verdict] || VERDICT.skip;
  $('cBadge').textContent = v.txt; $('cBadge').className = `vbadge ${v.cls}`;
  $('cScore').textContent = `${c.score}/${c.max}${v.sub ? ' · ' + v.sub : ''}`;
  $('cList').innerHTML = c.checks.map((chk) =>
    `<li class="${chk.pass ? 'pass' : 'fail'}"><span class="mark">${chk.pass ? '✓' : '✕'}</span>` +
    `<span>${chk.label}</span><span class="det">${chk.detail}</span></li>`).join('');
  $('cNote').textContent = c.note;
}

const FRESH_LABEL = { fresh: 'Fresh', aging: 'Aging', late: 'Late entry', expired: 'Expired' };
function renderTiming(sig) {
  const el = $('timing');
  if (!el) return;
  if (!sig.freshness || sig.freshness === 'untracked') {
    el.innerHTML = '<span class="muted">HOLD — no active trade window</span>';
    return;
  }
  const label = FRESH_LABEL[sig.freshness] || sig.freshness;
  const until = sig.valid_until_iso
    ? new Date(sig.valid_until_iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  const mins = sig.ms_left != null ? Math.max(0, Math.round(sig.ms_left / 60000)) : null;
  const left = mins != null ? `${mins} min (${sig.bars_left ?? '?'} bars) left` : '';
  el.innerHTML = `<span class="badge b-${sig.freshness}">${label}</span> <span class="muted">valid until ${until} · ${left}</span>`;
}

async function init() {
  // Default to 1h: on this engine's measured record it is the only timeframe
  // whose expectancy interval clears zero (+0.075R). 5m and 15m sit on or below
  // break-even, so opening on 5m quietly pointed at the weakest setting. A saved
  // choice still wins — this only changes the first-run default.
  const { lastSymbol = 'BTC-USD', lastTf = '1h' } = await chrome.storage.local.get(['lastSymbol', 'lastTf']);
  $('symbol').value = lastSymbol;
  $('tf').value = lastTf;
  $('go').onclick = analyze;
  $('symbol').addEventListener('keydown', (e) => e.key === 'Enter' && analyze());

  // Instrument dropdown: fill the search box and analyze immediately.
  $('preset').addEventListener('change', (e) => {
    const v = e.target.value;
    if (!v) return;
    $('symbol').value = v;
    e.target.selectedIndex = 0; // reset to placeholder so the same pick can re-fire
    analyze();
  });

  try {
    await send({ action: 'health' });
    $('backend').textContent = 'backend: connected';
    $('backend').style.color = '#22c55e';
  } catch {
    $('backend').textContent = 'backend: offline — run `npm start` in backend/';
    $('backend').style.color = '#f87171';
  }
}

init();
