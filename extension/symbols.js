// Turn what a chart site shows into the names Tiyaa understands, and its
// interval into one of Tiyaa's timeframes. Shared by the panel and detect.js.
(() => {
  const INDEX = {
    NIFTY: 'NIFTY', NIFTY50: 'NIFTY', NIFTY_50: 'NIFTY', CNXNIFTY: 'NIFTY', 'NIFTY 50': 'NIFTY',
    BANKNIFTY: 'BANKNIFTY', NIFTYBANK: 'BANKNIFTY', NIFTY_BANK: 'BANKNIFTY', CNXBANK: 'BANKNIFTY', 'NIFTY BANK': 'BANKNIFTY',
    FINNIFTY: 'FINNIFTY', CNXFINANCE: 'FINNIFTY', NIFTY_FIN_SERVICE: 'FINNIFTY', 'NIFTY FIN SERVICE': 'FINNIFTY',
    MIDCPNIFTY: 'MIDCPNIFTY', NIFTY_MID_SELECT: 'MIDCPNIFTY', 'NIFTY MID SELECT': 'MIDCPNIFTY',
    SENSEX: 'SENSEX', BSESENSEX: 'SENSEX', 'S&P BSE SENSEX': 'SENSEX', BANKEX: 'BANKEX',
    INDIAVIX: 'INDIAVIX', 'INDIA VIX': 'INDIAVIX',
  };
  const CRYPTO_EX = ['BINANCE', 'BYBIT', 'COINBASE', 'BITSTAMP', 'KRAKEN', 'OKX', 'BITFINEX', 'CRYPTO', 'CRYPTOCAP', 'DELTA', 'DELTAIN', 'DELTAEXCHANGE'];
  const FX_EX = ['FX', 'FX_IDC', 'OANDA', 'FXCM', 'FOREXCOM', 'PEPPERSTONE', 'ICMARKETS', 'SAXO', 'TVC', 'CAPITALCOM'];

  // NSE:RELIANCE, NIFTY1!, BANKNIFTY24DECFUT, NIFTY24DEC26000CE, BINANCE:BTCUSDT.P ...
  function normalize(raw) {
    if (!raw) return null;
    let s = String(raw).trim().toUpperCase().replace(/\s+/g, ' ');
    if (!s) return null;
    let ex = '';
    const m = s.match(/^([A-Z_]+):(.+)$/);
    if (m) { ex = m[1]; s = m[2]; }
    // TradingView continuous futures (NIFTY1!, MCX:GOLD1!) -> the instrument. Only
    // for Indian exchanges: COMEX:GC1! or NYMEX:CL1! are names Tiyaa knows as-is.
    const cont = s.replace(/\d!$/, '');
    if (['NSE', 'BSE', 'NFO', 'MCX'].includes(ex) || (!ex && INDEX[cont])) s = cont;
    if (INDEX[s]) return INDEX[s];
    const k = s.replace(/[\s_]/g, '');
    if (INDEX[k]) return INDEX[k];
    // Futures / options contracts -> the underlying (F&O data is read for the underlying).
    const c = s.match(/^([A-Z&-]+?)\d{2}(?:[A-Z]{3}|[1-9OND]\d{2})(?:\d+(?:\.\d+)?)?(FUT|CE|PE)$/);
    if (c) return INDEX[c[1]] || `${ex === 'BSE' ? 'BSE' : ex === 'MCX' ? 'MCX' : 'NSE'}:${c[1]}`;
    if (ex === 'NSE' || ex === 'BSE') return `${ex}:${s}`;
    // Keep the prefix: bare GOLD / SILVER mean international spot to Tiyaa, MCX:GOLD the MCX contract.
    if (ex === 'MCX') return `MCX:${s}`;
    if (FX_EX.includes(ex)) return s;
    if (CRYPTO_EX.includes(ex)) {
      if (ex.startsWith('DELTA')) return s.endsWith('.P') ? s : `${s}.P`;
      return s.replace(/\.P$/, '');
    }
    return s;
  }

  // '5', '15m', '60', '1h', '240', 'D', '1D', '1W' -> minutes
  function minutes(raw) {
    if (raw == null) return null;
    const t = String(raw).trim();
    let m = t.match(/^(\d+)$/); if (m) return +m[1];               // TradingView: "5", "60", "240"
    m = t.match(/^(\d*)\s*m(?:in(?:s|utes?)?)?$/); if (m) return +(m[1] || 1);   // "5m", "15 min"
    m = t.match(/^(\d*)\s*M$/); if (m) return +(m[1] || 1) * 43200;  // "1M" = one month
    m = t.toUpperCase().match(/^(\d*)\s*(S|H|HR|HOURS?|D|DAYS?|W|WEEKS?)$/);
    if (!m) return null;
    const n = +(m[1] || 1);
    return { S: n / 60, H: n * 60, D: n * 1440, W: n * 10080 }[m[2][0]];
  }
  const TF = [['5m', 5], ['15m', 15], ['1h', 60], ['4h', 240], ['1d', 1440]];
  const LABEL = (min) => min >= 43200 ? `${min / 43200}M` : min >= 10080 ? `${min / 10080}W` : min >= 1440 ? `${min / 1440}D` : min >= 60 && min % 60 === 0 ? `${min / 60}h` : `${min}m`;

  // Nearest Tiyaa timeframe; `exact` says whether the chart's interval is one.
  function timeframe(raw) {
    const min = minutes(raw);
    if (!min) return null;
    let best = TF[0];
    for (const t of TF) if (Math.abs(Math.log(t[1] / min)) < Math.abs(Math.log(best[1] / min))) best = t;
    return { tf: best[0], exact: best[1] === min, chart: LABEL(min) };
  }

  const KNOWN = /\b(BANKNIFTY|FINNIFTY|MIDCPNIFTY|NIFTY|SENSEX|BANKEX|INDIAVIX|CRUDEOIL[M]?|NATURALGAS|GOLDM?|SILVERM?|(?:BTC|ETH|SOL|BNB|XRP|DOGE|ADA|AVAX|LINK|DOT|LTC|MATIC|TRX)(?:USDT|USD)(?:\.P)?|(?:EUR|GBP|AUD|NZD|USD|XAU|XAG)(?:USD|JPY|CHF|CAD|INR))\b/;

  // Works for any site from the tab's address and title alone.
  function fromUrlTitle(url, title) {
    let u;
    try { u = new URL(url); } catch { return null; }
    const h = u.hostname, p = decodeURIComponent(u.pathname), q = u.searchParams;
    const out = (symbol, tf, site = h.replace(/^www\./, '')) => symbol ? { raw: symbol, symbol: normalize(symbol), tfRaw: tf || null, site } : null;
    if (h.endsWith('tradingview.com')) {
      if (q.get('symbol')) return out(q.get('symbol'), q.get('interval'));
      const m = p.match(/\/symbols\/([A-Z0-9_]+)-([A-Z0-9._!&-]+)/i);
      if (m) return out(`${m[1]}:${m[2]}`);
      const t = (title || '').match(/^(?:[\d.,]+\s+[▲▼+−-]?[\d.,%\s]*)?([A-Z][A-Z0-9._!&]{0,19})\b/);
      if (t) return out(t[1]);
    }
    if (h === 'kite.zerodha.com') {
      const m = p.match(/\/chart\/(?:ext\/)?(?:tvc|ciq|web)\/(?:tvc\/|ciq\/)?([A-Z]+)\/([^/]+)/i);
      if (m) return out(`${m[1]}:${m[2]}`);
    }
    if (h.endsWith('groww.in')) {
      const ix = p.match(/\/indices\/([a-z0-9-]+)/);
      if (ix) {
        const map = { nifty: 'NIFTY', 'nifty-bank': 'BANKNIFTY', 'nifty-financial-services': 'FINNIFTY', 'nifty-midcap-select': 'MIDCPNIFTY', 'sp-bse-sensex': 'SENSEX', 'bse-sensex': 'SENSEX', 'india-vix': 'INDIAVIX' };
        if (map[ix[1]]) return out(map[ix[1]]);
      }
      const fo = p.match(/\/(?:options|futures)\/([a-z0-9-]+)/);
      if (fo) { const k = fo[1].replace(/-/g, '').toUpperCase(); if (INDEX[k]) return out(INDEX[k]); }
      const ch = p.match(/\/charts\/(?:stocks|indices|fno)\/([A-Z0-9&-]+)/i);
      if (ch) return out(`NSE:${ch[1]}`);
    }
    if (h.endsWith('binance.com')) {
      const m = p.match(/\/(?:trade|futures)\/([A-Z0-9]+)_?([A-Z0-9]*)/i);
      if (m) return out(`BINANCE:${m[1]}${m[2]}`);
    }
    if (h.endsWith('delta.exchange')) {
      const m = p.match(/\/([A-Z0-9]{5,}(?:\.P)?)\/?$/i);
      if (m) return out(`DELTA:${m[1]}`);
    }
    if (h === 'finance.yahoo.com') {
      const m = p.match(/\/quote\/([^/]+)/);
      if (m) {
        const y = m[1].toUpperCase();
        const yi = { '^NSEI': 'NIFTY', '^NSEBANK': 'BANKNIFTY', '^BSESN': 'SENSEX', '^INDIAVIX': 'INDIAVIX' }[y];
        if (yi) return out(yi);
        const ns = y.match(/^(.+)\.(NS|BO)$/);
        if (ns) return out(`${ns[2] === 'NS' ? 'NSE' : 'BSE'}:${ns[1]}`);
        const fx = y.match(/^([A-Z]{6})=X$/); if (fx) return out(fx[1]);
        const cr = y.match(/^([A-Z]+)-USD$/); if (cr) return out(`${cr[1]}USD`);
        return out(y);
      }
    }
    if (h.endsWith('investing.com')) {
      const m = (title || '').match(/\(([A-Z0-9.&]{1,15})\)/);
      if (m) return out(m[1]);
    }
    const k = (title || '').toUpperCase().match(KNOWN);
    return k ? out(k[1]) : null;
  }

  self.TiyaaSym = { normalize, timeframe, fromUrlTitle, minutes };
})();
