// Opens the side panel from the toolbar icon, and keeps the icon's badge showing
// the sentiment lean for the instrument on each tab, even with the panel closed.
// Talks only to the local Tiyaa web UI (localhost:5055). Read-only.
importScripts('symbols.js', 'probe.js');

const BASE = 'http://localhost:5055';
const FRESH_MS = 3 * 60_000;          // re-read a symbol's sentiment at most this often
const cache = new Map();              // symbol -> { at, data }
const tabSym = new Map();             // tabId -> symbol shown on its badge

function openOnClick() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(openOnClick);
chrome.runtime.onStartup.addListener(openOnClick);

const LOOK = {
  bullish: ['▲', '#16a34a', 'Leaning bullish'],
  bearish: ['▼', '#dc2626', 'Leaning bearish'],
  mixed: ['–', '#ca8a04', 'Mixed'],
};
const n = (v) => v == null ? '—' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: Math.abs(v) >= 1 ? 2 : 5 });

function paint(tabId, symbol, d) {
  const [text, color, word] = LOOK[d.lean] || ['', '#64748b', d.lean];
  const p = d.range?.play;
  const title = `Tiyaa · ${symbol}: ${word} (${d.counts.bullish} bullish, ${d.counts.bearish} bearish, ${d.counts.neutral} neutral readings)`
    + (p ? `\nRange to trade ${n(p.low)} – ${n(p.high)}, price ${p.where}` : '')
    + `\nA count of readings, not a forecast · ${new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  chrome.action.setTitle({ tabId, title }).catch(() => {});
  tabSym.set(tabId, symbol);
}
function clear(tabId) {
  chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: 'Open Tiyaa' }).catch(() => {});
  tabSym.delete(tabId);
}

async function sentiment(symbol) {
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.data;
  const r = await fetch(`${BASE}/sentiment/api/${encodeURIComponent(symbol)}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  cache.set(symbol, { at: Date.now(), data });
  return data;
}

async function update(tabId, symbol) {
  if (!symbol) { clear(tabId); return; }
  try { paint(tabId, symbol, await sentiment(symbol)); } catch {
    // Tiyaa not running, or no data for this symbol: no badge rather than a stale one.
    clear(tabId);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'tiyaa-badge' && msg.tabId != null && msg.data) {
    cache.set(msg.data.symbol, { at: Date.now(), data: msg.data });   // the panel just read it
    paint(msg.tabId, msg.data.symbol, msg.data);
  }
});

// Read the chart when a tab finishes loading or changes title (most chart sites
// put the symbol in the title), and every 5 minutes for the visible tabs.
async function look(tab) {
  const d = await self.tiyaaRead(tab);
  if (d?.symbol) { if (d.symbol !== tabSym.get(tab.id)) update(tab.id, d.symbol); }
  else if (tabSym.has(tab.id)) clear(tab.id);
}
chrome.tabs.onUpdated.addListener((tabId, ch, tab) => {
  if (ch.status === 'complete' || ch.title) look(tab);
});
chrome.tabs.onRemoved.addListener((tabId) => tabSym.delete(tabId));
chrome.alarms.create('tiyaa-refresh', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener(async () => {
  for (const t of await chrome.tabs.query({ active: true })) {
    const d = await self.tiyaaRead(t);
    if (d?.symbol) { cache.delete(d.symbol); update(t.id, d.symbol); }
  }
});
