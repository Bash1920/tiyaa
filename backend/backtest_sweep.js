// Sweep the live engine across instruments × timeframes.
// Reports the CURRENT live config (stop 1xATR / target 2xATR) and the
// TAKE-filtered version (high confluence), so we can see which timeframe and
// instruments actually performed.
const { spawn } = require('child_process');
const path = require('path');
const md = require('./services/marketData');

const ML = path.join(__dirname, '..', 'ml');
const PY = path.join(ML, 'venv', 'bin', 'python');

function runPy(payload) {
  return new Promise((res, rej) => {
    const p = spawn(PY, [path.join(ML, 'backtest.py')], { cwd: ML });
    let o = '', e = '';
    p.stdout.on('data', (d) => (o += d));
    p.stderr.on('data', (d) => (e += d));
    p.on('close', () => { try { res(JSON.parse(o.trim())); } catch { rej(new Error(e || o)); } });
    p.stdin.write(JSON.stringify(payload));
    p.stdin.end();
  });
}

const INSTR = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XAUUSD', 'AAPL', 'NVDA', 'NIFTY', 'BANKNIFTY'];
const TFS = ['5m', '15m', '1h'];

(async () => {
  console.log('instrument     tf    sigs   CURRENT win/exp    TAKE-filtered win/exp/trades');
  console.log('─'.repeat(78));
  for (const s of INSTR) {
    for (const tf of TFS) {
      let candles;
      try { candles = await md.fetchCandles(s, tf, 600); }
      catch { console.log(`${s.padEnd(13)} ${tf.padEnd(4)} fetch failed`); continue; }
      let r;
      try {
        r = await runPy({ symbol: s, timeframe: tf, candles,
          params: { stop_mults: [1.0], target_mults: [2.0], min_confs: [0, 4], bars_valid: 8 } });
      } catch (e) { console.log(`${s.padEnd(13)} ${tf.padEnd(4)} py error`); continue; }
      const cur = r.combos.find((c) => c.min_conf === 0) || {};
      const filt = r.combos.find((c) => c.min_conf === 4) || {};
      console.log(
        `${s.padEnd(13)} ${tf.padEnd(4)} ${String(r.signals).padStart(5)}   ` +
        `${String(cur.win_rate ?? '–').padStart(5)}% / ${String(cur.expectancy_R ?? '–').padStart(6)}   ` +
        `${String(filt.win_rate ?? '–').padStart(5)}% / ${String(filt.expectancy_R ?? '–').padStart(6)} / ${filt.resolved ?? 0}`
      );
    }
  }
  console.log('done');
})();
