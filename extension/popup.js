const $ = (id) => document.getElementById(id);

function fmt(v) {
  return v == null ? '–' : (+v >= 1000 ? (+v).toFixed(2) : (+v).toPrecision(5));
}

async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res?.ok) throw new Error(res?.error || 'no response');
  return res.data;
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
    renderVariants(sig);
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

async function analyzeVision() {
  const btn = $('vision');
  btn.disabled = true;
  btn.textContent = '📷 AI is reading the chart…';
  $('err').classList.add('hidden');
  try {
    const symbol = $('symbol').value.trim().toUpperCase() || undefined;
    const data = await send({ action: 'analyze_image', symbol, timeframe: $('tf').value });
    const v = data.vision;
    $('visionResult').classList.remove('hidden');
    $('vSide').textContent = v.signal;
    $('vSide').className = `side ${v.signal}`;
    $('vConf').textContent = `${v.confidence}% · AI vision · ${v.symbol}`;
    $('vTrend').textContent = v.trend + (v.is_price_chart ? '' : ' (no price chart detected)');
    $('vLevels').textContent = [v.entry_price, v.target_price, v.stop_loss]
      .map((x) => (x == null ? '–' : fmt(x))).join(' / ');
    $('vNarrative').textContent = v.narrative || '';
    $('vCaveats').textContent = v.caveats ? `Caveats: ${v.caveats}` : '';
    if (v.usage) {
      $('vCost').textContent = `${v.usage.input_tokens} in / ${v.usage.output_tokens} out tokens · ${v.model_version}`;
    }
    if (data.rules && !data.rules.error) {
      // Also refresh the numeric panel so both reads are visible side by side
      renderRules(data.rules);
    }
    // Combined confirmation (rule signal cross-checked against AI vision)
    renderConfirmation(data.confirmation);
  } catch (e) {
    $('err').textContent = e.message;
    $('err').classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = '📷 Analyze visible chart with AI vision';
  }
}

function renderRules(sig) {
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
  renderVariants(sig);
}

// Both exit models on this same signal. Without this the popup shows levels with
// no way to tell which model produced them — and an R:R of 0.6 with no label
// reads like a fault to anyone who remembers it being 2.0.
function renderVariants(sig) {
  const box = $('variants');
  if (!box) return;
  const v = sig.exit_variants;
  if (!v || !['BUY', 'SELL'].includes(sig.signal)) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const rows = Object.entries(v).map(([name, p]) => {
    const on = name === sig.exit_profile;
    return `<div class="vrow ${on ? 'on' : ''}"><span class="vn">${name}</span>`
      + `<span>T ${fmt(p.target_price)}</span><span>S ${fmt(p.stop_loss)}</span>`
      + `<span>R:R ${p.risk_reward_ratio}</span></div>`;
  }).join('');
  box.innerHTML = `<h4>Exit models — both enter ${sig.signal} at ${fmt(sig.entry_price)}</h4>` + rows;
}

// LLM signal, head-to-head with the rule engine on the same bar and entry.
// Both are recorded server-side, so the comparison builds whether or not you
// act on either. Labelled experimental because it has no validated record and,
// unlike the rule engine, cannot be backtested honestly.
async function runLlmSignal() {
  const btn = $('llm');
  const box = $('llmBox');
  const symbol = $('symbol').value.trim().toUpperCase();
  if (!symbol) return;
  btn.disabled = true;
  btn.textContent = '🧠 asking…';
  box.classList.remove('hidden');
  box.innerHTML = '<div class="vrow">Asking the model…</div>';
  try {
    const d = await send({ action: 'llm_signal', symbol, timeframe: $('tf').value });
    const { llm, rules, agree } = d;
    box.innerHTML = `<h4>LLM vs rules — entry ${fmt(llm.entry_price)}</h4>`
      + `<div class="vrow on"><span class="vn">LLM</span><span class="${llm.signal}">${llm.signal}</span>`
      + `<span>${llm.confidence}%</span><span>T ${fmt(llm.target_price)}</span><span>S ${fmt(llm.stop_loss)}</span></div>`
      + `<div class="vrow"><span class="vn">rules</span><span class="${rules.signal}">${rules.signal}</span>`
      + `<span>${rules.confidence}%</span><span>T ${fmt(rules.target_price)}</span><span>S ${fmt(rules.stop_loss)}</span></div>`
      + `<div style="margin-top:5px;font-size:10px;color:${agree ? '#4ade80' : '#fbbf24'}">`
      + `${agree ? '✓ both engines agree' : '⚠ engines disagree — neither validated, treat as unresolved'}</div>`
      + `<div style="margin-top:3px;font-size:10px;color:#6b7280">${llm.reason || ''}</div>`
      + `<div style="margin-top:4px;font-size:9px;color:#6b7280">${llm.model_version} · recorded · no validated track record yet</div>`;
  } catch (e) {
    box.innerHTML = `<div class="vrow" style="color:#f87171">LLM signal failed: ${e.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '🧠 LLM signal (experimental)';
  }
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
  $('vision').onclick = analyzeVision;
  $('llm').onclick = runLlmSignal;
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
