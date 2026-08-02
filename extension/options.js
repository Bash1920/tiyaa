const DEFAULTS = {
  backendUrl: 'http://localhost:3000',
  refreshSec: 30,
};

async function load() {
  const s = await chrome.storage.local.get(DEFAULTS);
  for (const k of Object.keys(DEFAULTS)) document.getElementById(k).value = s[k];
}

document.getElementById('save').onclick = async () => {
  await chrome.storage.local.set({
    backendUrl: document.getElementById('backendUrl').value.trim() || DEFAULTS.backendUrl,
    refreshSec: +document.getElementById('refreshSec').value || DEFAULTS.refreshSec,
  });
  const saved = document.getElementById('saved');
  saved.textContent = 'Saved ✓';
  setTimeout(() => (saved.textContent = ''), 1500);
};

load();
