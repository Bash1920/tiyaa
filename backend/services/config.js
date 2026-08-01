// Runtime config store (API keys + provider choice) saved from the in-app
// Settings panel. Written to backend/config.json (gitignored). Read fresh on
// every access so changes take effect live, without a server restart.
const fs = require('fs');
const path = require('path');

const FILE = process.env.CONFIG_PATH || path.join(__dirname, '..', 'config.json');

function read() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}

function get() {
  return read();
}

// Patch keys: undefined = leave unchanged, '' or null = clear, else set.
function update(patch) {
  const cur = read();
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (v === null || v === '') delete cur[k];
    else cur[k] = typeof v === 'string' ? v.trim() : v;
  }
  fs.writeFileSync(FILE, JSON.stringify(cur, null, 2));
  return cur;
}

module.exports = { get, update };
