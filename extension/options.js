const DEFAULTS = {
  backendUrl: 'http://localhost:3000',
  refreshSec: 30,
  minConfidence: 60,
  visionProvider: 'auto',
};

async function load() {
  const s = await chrome.storage.local.get(DEFAULTS);
  for (const k of Object.keys(DEFAULTS)) document.getElementById(k).value = s[k];
}

document.getElementById('save').onclick = async () => {
  await chrome.storage.local.set({
    backendUrl: document.getElementById('backendUrl').value.trim() || DEFAULTS.backendUrl,
    refreshSec: +document.getElementById('refreshSec').value || DEFAULTS.refreshSec,
    minConfidence: +document.getElementById('minConfidence').value || DEFAULTS.minConfidence,
    visionProvider: document.getElementById('visionProvider').value || DEFAULTS.visionProvider,
  });
  const saved = document.getElementById('saved');
  saved.textContent = 'Saved ✓';
  setTimeout(() => (saved.textContent = ''), 1500);
};

load();
