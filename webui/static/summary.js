// Test summary: where a backtest stands and what to improve. Shared by the
// Strategy Lab and the Analyze page. Every number comes from lab/summary.py;
// the optional AI write-up only rewords it.
const SUM_DOT = { good: 'up', warn: 'warn', bad: 'down', info: 'muted' };
const SUM_ICON = { good: '●', warn: '▲', bad: '■', info: '○' };
const sumStore = new Map();   // id -> facts sent to the AI write-up
let sumSeq = 0;

function summaryHtml(S, ctx = {}) {
  if (!S) return '';
  const id = `sum${++sumSeq}`;
  sumStore.set(id, {
    strategy: ctx.strategy || '', instrument: ctx.symbol || '', timeframe: ctx.timeframe || '',
    headline: S.headline, where_it_stands: S.stand, findings: (S.findings || []).map((f) => `${f.area} (${f.level}): ${f.text}`),
    next_steps: S.next_steps, progress: S.progress?.text || null,
  });
  const f = (S.findings || []).map((x) => `<li><span class="${SUM_DOT[x.level] || ''}" title="${esc(x.level)}">${SUM_ICON[x.level] || '·'}</span>
      <b>${esc(x.area)}.</b> ${esc(x.text)}</li>`).join('');
  return `<div class="card sumcard" id="${id}">
    <div class="row"><h3 style="margin:0">Test summary</h3><span class="spacer"></span>
      <button class="ghost" data-explain="${id}" title="Ask the AI (Groq) to reword these facts. It may not add numbers; any it adds are flagged.">AI write-up</button></div>
    <div class="sumhead">${esc(S.headline)}</div>
    ${(S.stand || []).map((p) => `<p style="margin:4px 0">${esc(p)}</p>`).join('')}
    ${S.progress ? `<div class="note" style="margin-top:6px"><b>Since your last run.</b> ${esc(S.progress.text)}</div>` : ''}
    <div class="grid" style="grid-template-columns:3fr 2fr;margin-top:12px">
      <div><div class="muted sumlab">What the test shows</div><ul class="sumlist">${f}</ul></div>
      <div><div class="muted sumlab">What to try next</div><ol class="sumsteps">${(S.next_steps || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div>
    </div>
    <div class="sumai"></div>
    <p class="note" style="margin-bottom:0">● strength &nbsp;▲ watch &nbsp;■ problem &nbsp;○ for information. All figures are after costs; 1R is the amount risked on a trade.</p>
  </div>`;
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-explain]');
  if (!b) return;
  const id = b.dataset.explain;
  const box = document.querySelector(`#${id} .sumai`);
  b.disabled = true;
  box.innerHTML = '<div class="empty" style="padding:12px"><span class="spin"></span> Writing…</div>';
  try {
    const r = await fetch('/lab/api/explain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sumStore.get(id)) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    box.innerHTML = `<div class="aibox">${esc(d.text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>')}
      <div class="note">Written by ${esc(d.model)} from the facts above.${d.unverified_numbers.length
        ? ` <span class="warn">It used numbers not in the test: ${esc(d.unverified_numbers.join(', '))}. Trust the facts above instead.</span>` : ' Every number in it was checked against the test.'}</div></div>`;
  } catch (err) {
    box.innerHTML = `<div class="errbox">AI write-up failed: ${esc(err.message)}</div>`;
  }
  b.disabled = false;
});
