// CLI: node backtest.js SYMBOL TIMEFRAME
// Fetches max history and runs ml/backtest.py to sweep stop/target/confluence.
const { spawn } = require('child_process');
const path = require('path');
const marketData = require('./services/marketData');

const ML_DIR = path.join(__dirname, '..', 'ml');
const PY = path.join(ML_DIR, 'venv', 'bin', 'python');

function runPy(payload) {
  return new Promise((resolve, reject) => {
    const p = spawn(PY, [path.join(ML_DIR, 'backtest.py')], { cwd: ML_DIR });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      try { resolve(JSON.parse(out.trim())); }
      catch { reject(new Error(`python exited ${code}: ${err || out}`)); }
    });
    p.stdin.write(JSON.stringify(payload));
    p.stdin.end();
  });
}

async function main() {
  const symbol = (process.argv[2] || 'BTC-USD').toUpperCase();
  const timeframe = process.argv[3] || '1h';
  const candles = await marketData.fetchCandles(symbol, timeframe, 1000);
  console.log(`\n${symbol} ${timeframe} — ${candles.length} candles fetched`);
  const r = await runPy({ symbol, timeframe, candles, params: {} });
  console.log(`Directional signals in sample: ${r.signals}\n`);

  const top = r.combos.filter((c) => c.resolved >= 15).slice(0, 8);
  console.log('stop×ATR  target×ATR  minConf  trades  win%   expectancy(R)');
  console.log('─'.repeat(62));
  for (const c of top) {
    console.log(
      `  ${c.stop_mult.toFixed(1)}      ${c.target_mult.toFixed(1)}` +
      `        ${c.min_conf}      ${String(c.trades).padStart(4)}   ` +
      `${String(c.win_rate ?? '–').padStart(5)}  ${String(c.expectancy_R ?? '–').padStart(7)}`
    );
  }
  // Current live config for comparison: stop 1.0, target 2.0, no filter
  const cur = r.combos.find((c) => c.stop_mult === 1.0 && c.target_mult === 2.0 && c.min_conf === 0);
  if (cur) {
    console.log('─'.repeat(62));
    console.log(`CURRENT live config (1.0 / 2.0 / no filter): win ${cur.win_rate}%  expectancy ${cur.expectancy_R} R  (${cur.trades} trades)`);
  }
}

main().catch((e) => { console.error('backtest failed:', e.message); process.exit(1); });
