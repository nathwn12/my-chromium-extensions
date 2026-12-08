'use strict';

const debugToggleEl = document.getElementById('debug-toggle');
const debugCopyEl = document.getElementById('debug-copy');
const debugLogEl = document.getElementById('debug-log');
const debugStatusEl = document.getElementById('debug-status');

const DEBUG_KEY = 'debugMode';
const DEBUG_LOG_KEY = 'debugLog';
const DEBUG_VIEW = 200;

globalThis.SlowedReverbDebugUi = { formatDebugLines };

void loadDebugUi();

if (debugToggleEl) debugToggleEl.addEventListener('change', () => {
  void setDebugMode(debugToggleEl.checked);
});

if (debugCopyEl) debugCopyEl.addEventListener('click', () => {
  void copyDebugLog();
});

function formatDebugLines(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.slice(-DEBUG_VIEW).map((entry) => {
    const stamp = Number(entry && entry.ts);
    const iso = Number.isFinite(stamp) ? new Date(stamp).toISOString() : '';
    const src = typeof entry.src === 'string' ? entry.src : '';
    const event = typeof entry.event === 'string' ? entry.event : '';
    const detail = typeof entry.detail === 'string' ? entry.detail : '';
    return [iso, src, event, detail].filter(Boolean).join(' ');
  });
}

async function loadDebugUi() {
  if (!debugToggleEl || !debugLogEl || !debugStatusEl) return;
  try {
    const stored = await chrome.storage.local.get({ [DEBUG_KEY]: false, [DEBUG_LOG_KEY]: [] });
    const enabled = Boolean(stored && stored[DEBUG_KEY]);
    debugToggleEl.checked = enabled;
    const lines = formatDebugLines(stored && stored[DEBUG_LOG_KEY]);
    debugLogEl.value = lines.join('\n');
    debugStatusEl.textContent = lines.length === 0
      ? 'Debug mode ' + (enabled ? 'on. No log entries yet.' : 'off.')
      : 'Debug mode ' + (enabled ? 'on.' : 'off.') + ' Last ' + lines.length + ' lines.';
  } catch {
    debugStatusEl.textContent = 'Debug log unavailable.';
  }
}

async function setDebugMode(enabled) {
  if (!debugStatusEl) return;
  try {
    await chrome.storage.local.set({ [DEBUG_KEY]: Boolean(enabled) });
  } catch {
    debugStatusEl.textContent = 'Could not save debug mode.';
    return;
  }
  await loadDebugUi();
}

async function copyDebugLog() {
  if (!debugLogEl || !debugStatusEl) return;
  const text = debugLogEl.value;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      debugStatusEl.textContent = 'Log copied.';
      return;
    }
  } catch {
  }
  try {
    debugLogEl.focus();
    debugLogEl.select();
    if (!document.execCommand('copy')) throw new Error('copy failed');
    debugStatusEl.textContent = 'Log copied.';
  } catch {
    debugStatusEl.textContent = 'Could not copy. Select the log and copy it manually.';
  }
}
