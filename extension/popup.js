// Popup: symbol in, signal out. Mirrors the web page exactly — the two surfaces
// showing different things for the same instrument is worse than either being
// slightly plainer.

const $ = (id) => document.getElementById(id);

const fmt = (v) => v == null ? '–'
  : (Math.abs(+v) >= 1000 ? (+v).toLocaleString(undefined, { maximumFractionDigits: 2 })
                          : String(+(+v).toPrecision(6)));

// The service worker idles out after ~30s, so a message sent while it is being
// torn down rejects before any listener sees it. Retrying briefly lets it finish
// waking — this is what stops the extension needing a manual reload.
//
// Only pre-flight failures retry. "Port closed" is excluded on purpose: the
// worker may already have issued the request, and a retry would repeat it.
const WAKING_UP = /Could not establish connection|Receiving end does not exist/i;
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(msg, tries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const res = await chrome.runtime.sendMessage(msg);
      if (!res?.ok) throw new Error(res?.error || 'no response from backend');
      return res.data;
    } catch (e) {
      lastErr = e;
      if (attempt === tries - 1 || !WAKING_UP.test(e.message || '')) throw e;
      await nap(200 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function analyze() {
  const btn = $('go');
  const symbol = $('symbol').value.trim().toUpperCase();
  if (!symbol) { $('err').textContent = 'enter a symbol'; return; }
  btn.disabled = true; btn.textContent = '…';
  $('err').textContent = '';
  try {
    const sig = await send({
      action: 'analyze', symbol,
      timeframe: $('tf').value,
      engine: $('engine').value,
    });
    render(sig);
    await chrome.storage.local.set({
      lastSymbol: symbol, lastTf: $('tf').value, lastEngine: $('engine').value,
    });
    loadHistory(symbol);
  } catch (e) {
    // Distinguish "the worker was asleep" from "your server is down" — the old
    // message blamed the backend for both, which sends you debugging the wrong
    // thing.
    $('err').textContent = WAKING_UP.test(e.message || '')
      ? 'Extension worker was waking up — press Analyze again.'
      : e.message;
    $('out').classList.add('hidden');
  } finally {
    btn.disabled = false; btn.textContent = 'Analyze';
  }
}

function render(s) {
  $('out').classList.remove('hidden');
  $('side').textContent = s.signal;
  $('side').className = `side ${s.signal}`;
  $('conf').textContent = `${s.confidence}% · ${s.symbol} ${s.timeframe}`;
  $('eng').textContent = { llm: 'AI', ict: 'ICT 2022', crt: 'CRT + TBS', rules: 'rules' }[s.engine] || s.engine;
  $('reason').textContent = s.reason || '';
  $('entry').textContent = fmt(s.entry_price);
  $('target').textContent = fmt(s.target_price);
  $('stop').textContent = fmt(s.stop_loss);
  $('rr').textContent = s.risk_reward_ratio != null ? s.risk_reward_ratio : '–';

  // Both live engines supply key_factors.
  const chips = s.key_factors || [];
  $('chips').innerHTML = chips.map((c) => `<span class="chip">${c}</span>`).join('');

  const bits = [];
  if (s.freshness) bits.push(s.freshness + (s.bars_left != null ? ` · ${s.bars_left} bars left` : ''));
  if (s.model_version) bits.push(s.model_version);
  bits.push(new Date().toLocaleTimeString());
  $('meta').textContent = bits.join('  ·  ');
}

async function loadHistory(symbol) {
  try {
    const rows = await send({ action: 'signals', symbol, limit: 8 });
    if (!rows?.length) { $('histCard').classList.add('hidden'); return; }
    $('histCard').classList.remove('hidden');
    $('hist').innerHTML = rows.map((x) =>
      `<div><span class="s ${x.signal_type}">${x.signal_type}</span>`
      + `<span>${fmt(x.entry_price)}</span>`
      + `<span style="color:#6b7280">${x.confidence ?? '–'}%</span>`
      + `<span style="color:#6b7280;margin-left:auto">${(x.created_at || '').replace('T', ' ').slice(5, 16)}</span></div>`
    ).join('');
  } catch {
    // History is a nicety; a signal without it is still useful.
    $('histCard').classList.add('hidden');
  }
}

(async () => {
  const st = await chrome.storage.local.get(['lastSymbol', 'lastTf', 'lastEngine']);
  $('symbol').value = st.lastSymbol || 'BTCUSD';

  // Restore the remembered choices ONLY if they still exist. Engines and
  // timeframes get removed, and a stored value that no longer exists made every
  // popup open fail with "unknown engine 'crt'" — the saved preference outlived
  // the thing it referred to. Assigning an absent <option> leaves the select
  // blank, so check membership rather than assigning blindly.
  const valid = (id, v) => v && [...$(id).options].some((o) => o.value === v);
  if (valid('tf', st.lastTf)) $('tf').value = st.lastTf;
  if (valid('engine', st.lastEngine)) $('engine').value = st.lastEngine;

  $('go').onclick = analyze;
  $('symbol').addEventListener('keydown', (e) => e.key === 'Enter' && analyze());
  $('tf').onchange = analyze;
  $('engine').onchange = analyze;
  $('pick').onchange = () => {
    if ($('pick').value) { $('symbol').value = $('pick').value; analyze(); }
  };

  // Say plainly when the backend is not running — the most common cause of an
  // empty popup, and the one people waste the most time on.
  try {
    await send({ action: 'health' });
    analyze();
  } catch {
    $('err').textContent = 'Backend not reachable at localhost:3000 — start it with: npm start';
  }
})();
