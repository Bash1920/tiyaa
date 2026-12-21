// Reads the instrument and interval from the chart on any page. Run by the panel
// and the background worker with chrome.scripting in every frame of the active
// tab, in the page's own world, so it can ask the chart itself.
//
// Most chart sites are built on TradingView's charting library: TradingView,
// Groww, Dhan, Kite, Upstox, Fyers, Angel One, Delta, Binance and most forex
// brokers. The library exposes the chart in the frame that draws it
// (tradingViewApi / TradingViewApi / tvWidget), and its symbol() is the exact
// ticker, e.g. "NSE:RELIANCE:reliance-industries-ltd:CASH:STOCKS" on Groww.
// Pages that are not built on it fall back to the toolbar text, and then
// (in the panel) to the tab's address and title.
//
// Must stay self-contained: chrome.scripting sends only this function's source.
// Reads only; it never clicks or types.
function tiyaaProbe() {
  const out = { href: location.href, title: document.title, top: window === window.top };
  const tryChart = (c) => {
    if (!c) return false;
    try {
      const s = c.symbol();
      if (!s) return false;
      out.sym = String(s);
      try { out.res = String(c.resolution()); } catch { /* */ }
      try {
        const e = c.symbolExt && c.symbolExt();
        if (e) out.ext = { name: e.name, exchange: e.exchange || e.listed_exchange, ticker: e.ticker, type: e.type };
      } catch { /* */ }
      out.how = 'chart';
      return true;
    } catch { return false; }
  };
  try {
    for (const api of [window.tradingViewApi, window.TradingViewApi]) {
      if (api && typeof api.activeChart === 'function' && tryChart(api.activeChart())) return out;
    }
    const w = window.tvWidget || window.widget;
    if (w && typeof w.activeChart === 'function' && tryChart(w.activeChart())) return out;
  } catch { /* chart still loading */ }
  // Not exposed: the symbol button and interval in a TradingView-style toolbar.
  const t = document.querySelector('#header-toolbar-symbol-search')?.textContent?.trim();
  if (t) { out.sym = t; out.how = 'toolbar'; }
  const iv = document.querySelector('#header-toolbar-intervals');
  if (iv) out.res = (iv.querySelector('[aria-checked="true"], [aria-pressed="true"]') || iv).textContent.trim().split(/\s+/)[0];
  if (out.sym) return out;

  // Charts of their own (HeatCharting, exchange terminals...): the instrument's
  // name shown near the top of the page, the biggest one there (watchlists sit
  // lower and in smaller type), and the interval button that looks selected,
  // else the one nearest the name.
  const FX = '(?:EUR|USD|GBP|JPY|AUD|NZD|CAD|CHF|XAU|XAG|INR)';
  const TICK = new RegExp(`^(?:[A-Z]{2,12}:)?(?:[A-Z0-9]{2,12}(?:USDT|USDC|USD|BUSD|PERP|INR)(?:\\.P|-PERP|-SWAP|PERP)?|${FX}\\/?${FX}|BTC|ETH|NIFTY(?: ?50)?|BANKNIFTY|FINNIFTY|SENSEX|[A-Z]{2,10}\\/(?:USDT|USDC|USD|INR))$`);
  const RES = /^(?:\d{1,2}\s?(?:m|min|h|H|D|W)|1?D|1?W|[1-9]\d{0,2})$/;
  const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top >= 0 && r.top < Math.max(260, innerHeight * 0.3) ? r : null; };
  const leaves = [...document.querySelectorAll('body *')].filter((el) => !el.children.length || (el.childNodes.length === 1 && el.firstChild.nodeType === 3)).slice(0, 6000);
  let best = null;
  for (const el of leaves) {
    const s = (el.textContent || '').trim();
    if (s.length < 3 || s.length > 24 || !TICK.test(s)) continue;
    const r = seen(el);
    if (!r) continue;
    const score = parseFloat(getComputedStyle(el).fontSize) * 2 - r.top / 40 - r.left / 400;
    if (!best || score > best.score) best = { s, r, score };
  }
  if (best) { out.sym = best.s; out.how = 'page'; }
  let pick = null;
  for (const el of leaves) {
    const s = (el.textContent || '').trim();
    if (!s || s.length > 5 || !RES.test(s)) continue;
    const r = seen(el);
    if (!r) continue;
    const box = el.closest('button, [role="tab"], [role="radio"], [role="option"], li, a') || el;
    const on = box.getAttribute('aria-pressed') === 'true' || box.getAttribute('aria-selected') === 'true' || box.getAttribute('aria-checked') === 'true'
      || /(^|[\s_-])(active|selected|current|is-on|on)([\s_-]|$)/i.test(box.className || '');
    // Without a name to measure from, only a button that looks selected counts.
    const dist = best ? Math.hypot(r.left - best.r.left, r.top - best.r.top) : (on ? 0 : Infinity);
    const score = (on ? 10000 : 0) - dist;
    if (dist < 700 && (!pick || score > pick.score)) pick = { s, score };
  }
  if (pick) out.res = pick.s.replace(/\s/g, '').replace(/min$/, 'm');
  return out;
}
self.tiyaaProbe = tiyaaProbe;

// In the panel and the worker: read a tab. Pages Chrome does not let extensions
// read (chrome://, the Web Store) give null; so does a tab with no chart.
self.tiyaaRead = async function (tab) {
  if (!tab?.id || !/^https?:/.test(tab.url || '')) return null;
  let results = [];
  try {
    results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, world: 'MAIN', func: tiyaaProbe });
  } catch { /* page not readable: fall back to its address and title */ }
  return self.TiyaaSym.fromProbes(results, tab);
};
