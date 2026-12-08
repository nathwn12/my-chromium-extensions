'use strict';

const toggleEl = /** @type {HTMLInputElement} */ (document.getElementById('debug-toggle'));
const logEl = /** @type {HTMLTextAreaElement} */ (document.getElementById('debug-log'));
const copyBtnEl = /** @type {HTMLButtonElement} */ (document.getElementById('copy-log'));
const DEBUG_MODE_KEY = 'debugMode';
const DEBUG_LOG_KEY = 'debugLog';
const MAX_LINES = 200;

function formatLog(entries) {
  if (!Array.isArray(entries)) return '';
  return entries.slice(-MAX_LINES).map((entry) => {
    const time = new Date(Number(entry.t) || 0).toISOString().slice(11, 23);
    const fields = Object.keys(entry || {})
      .filter((key) => key !== 't')
      .map((key) => key + '=' + JSON.stringify(entry[key]))
      .join(' ');
    return time + ' ' + String(entry.type || 'event') + (fields ? ' ' + fields : '');
  }).join('\n');
}

async function render() {
  const stored = await chrome.storage.local.get([DEBUG_MODE_KEY, DEBUG_LOG_KEY]);
  toggleEl.checked = Boolean(stored[DEBUG_MODE_KEY]);
  logEl.value = formatLog(stored[DEBUG_LOG_KEY]);
}

toggleEl.addEventListener('change', async () => {
  const enabled = toggleEl.checked;
  await chrome.storage.local.set({ [DEBUG_MODE_KEY]: enabled });
  if (!enabled) {
    await chrome.storage.local.remove(DEBUG_LOG_KEY);
    logEl.value = '';
  }
});

copyBtnEl.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(logEl.value);
    copyBtnEl.textContent = 'Copied';
    setTimeout(() => { copyBtnEl.textContent = 'Copy log'; }, 1200);
  } catch {}
});

chrome.storage.onChanged?.addListener?.((changes, area) => {
  if (area !== 'local') return;
  if (Object.prototype.hasOwnProperty.call(changes, DEBUG_MODE_KEY)
    || Object.prototype.hasOwnProperty.call(changes, DEBUG_LOG_KEY)) {
    void render();
  }
});

void render();
