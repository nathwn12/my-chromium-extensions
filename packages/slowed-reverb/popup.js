const pageTitleEl = document.getElementById('page-title');
const resetBtnEl = document.getElementById('reset-btn');
const statusPillEl = document.getElementById('status-pill');

document.getElementById('settings-btn')?.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});
const statusTextEl = document.getElementById('status-text');
const powerToggleEl = document.getElementById('power-toggle');
const slowSliderEl = document.getElementById('slow-slider');
const slowReadoutEl = document.getElementById('slow-readout');
const intensitySliderEl = document.getElementById('intensity-slider');
const intensityReadoutEl = document.getElementById('intensity-readout');
const slowFillEl = document.getElementById('slow-slider-track');
const intensityFillEl = document.getElementById('intensity-slider-track');

const {
  formatPercent,
  formatRate,
  resolveStatus,
  getDefaultSettings,
  normalizeSettings,
  loadSiteState,
  saveSiteState,
} = globalThis.SlowedReverbShared;
const defaultSettings = getDefaultSettings();

const APPLY_THROTTLE_MS = 40;
const POPUP_STATUS_KEY = 'popupStatus';
const CACHED_STATES = new Set(['active', 'waiting', 'error', 'off']);

let activeTabId = null;
let siteKey = '';
let popupState = {
  eligible: false,
  bypass: false,
  settings: normalizeSettings(),
};
let pollTimer = null;
let lastApplyTime = 0;
let statusEpoch = 0;
let saveFailed = false;
let cachedSignature = '';

void init();
powerToggleEl.addEventListener('change', () => {
  void updateTabBypass(!powerToggleEl.checked);
});

slowSliderEl.addEventListener('input', () => {
  const settings = { ...popupState.settings, slow: Number(slowSliderEl.value) };
  applySettingsToUi(settings);
  throttledApply(settings);
});

slowSliderEl.addEventListener('pointerup', () => {
  const settings = { ...popupState.settings, slow: Number(slowSliderEl.value) };
  applySettingsToUi(settings);
  void applySettings(settings);
});

slowSliderEl.addEventListener('change', () => {
  const settings = { ...popupState.settings, slow: Number(slowSliderEl.value) };
  applySettingsToUi(settings);
  void applySettings(settings);
});

intensitySliderEl.addEventListener('input', () => {
  const settings = { ...popupState.settings, reverbIntensity: Number(intensitySliderEl.value) };
  applySettingsToUi(settings);
  throttledApply(settings);
});

intensitySliderEl.addEventListener('pointerup', () => {
  const settings = { ...popupState.settings, reverbIntensity: Number(intensitySliderEl.value) };
  applySettingsToUi(settings);
  void applySettings(settings);
});

intensitySliderEl.addEventListener('change', () => {
  const settings = { ...popupState.settings, reverbIntensity: Number(intensitySliderEl.value) };
  applySettingsToUi(settings);
  void applySettings(settings);
});

resetBtnEl.addEventListener('click', () => {
  applySettingsToUi(defaultSettings);
  void applySettings(defaultSettings);
});

async function init() {
  const epoch = ++statusEpoch;
  saveFailed = false;
  let cached = null;
  try {
    cached = await loadCachedStatus();
  } catch {}
  if (isValidCachedStatus(cached)) {
    cachedSignature = signatureOf(cached);
    renderStatus(cached);
  } else {
    renderStatus({ state: 'starting', tone: 'starting', label: 'Starting', reason: 'Checking tab...' });
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
    pageTitleEl.textContent = getPageLabel(tab?.url || '');

    if (!activeTabId) {
      setSupportedUi(false);
      if (epoch === statusEpoch) renderStatus({ state: 'off', tone: 'off', label: 'Unsupported', reason: 'No active tab.' });
      return;
    }

    const state = await chrome.runtime.sendMessage({ type: 'GET_POPUP_STATE', tabId: activeTabId });
    siteKey = state?.siteKey || '';

    const savedToggle = siteKey ? await loadSiteState(siteKey) : null;

    popupState = {
      eligible: Boolean(state?.eligible),
      bypass: savedToggle !== null ? !savedToggle : Boolean(state?.bypass),
      settings: normalizeSettings(state?.settings),
    };

    powerToggleEl.checked = !popupState.bypass;
    applySettingsToUi(popupState.settings);
    setSupportedUi(popupState.eligible);
    await refreshLiveStatus(epoch);

    if (popupState.eligible) {
      pollTimer = setInterval(() => {
        void refreshLiveStatus(statusEpoch);
      }, 1000);
    }
  } catch {
    setSupportedUi(false);
    if (epoch === statusEpoch) renderStatus({ state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for tab.' });
  }
}

function getPageLabel(url) {
  try {
    const host = new URL(url).hostname;
    if (host === 'music.youtube.com') return 'YouTube Music';
  } catch {}
  return 'Unsupported';
}

function setSupportedUi(supported) {
  slowSliderEl.disabled = !supported;
  intensitySliderEl.disabled = !supported;
  powerToggleEl.disabled = !supported;
}

function applySettingsToUi(settings) {
  const normalized = normalizeSettings(settings);
  popupState.settings = normalized;
  slowSliderEl.value = String(normalized.slow);
  intensitySliderEl.value = String(normalized.reverbIntensity);
  const slowText = formatRate(normalized.slow);
  const intensityText = formatPercent(normalized.reverbIntensity);
  slowReadoutEl.textContent = slowText;
  slowSliderEl.setAttribute('aria-valuetext', slowText);
  intensityReadoutEl.textContent = intensityText;
  intensitySliderEl.setAttribute('aria-valuetext', intensityText.replace('%', ' percent'));
  syncSliderFill(slowSliderEl, slowFillEl);
  syncSliderFill(intensitySliderEl, intensityFillEl);
}

function syncSliderFill(slider, track) {
  const min = Number(slider.min);
  const max = Number(slider.max);
  const span = max - min;
  const value = Number(slider.value);
  const fill = Number.isFinite(span) && span > 0
    ? Math.max(0, Math.min(100, Math.round((value - min) / span * 100)))
    : 0;
  track?.style?.setProperty('--fill', fill + '%');
}

function throttledApply(settings) {
  const now = Date.now();
  if (now - lastApplyTime >= APPLY_THROTTLE_MS) {
    lastApplyTime = now;
    void applyLiveSettings(settings);
  }
}

async function applyLiveSettings(settings) {
  const normalized = normalizeSettings(settings);
  popupState.settings = normalized;
  if (activeTabId && popupState.eligible) {
    try {
      await chrome.tabs.sendMessage(activeTabId, { type: 'APPLY_LIVE_SETTINGS', settings: normalized });
    } catch {
    }
  }
}

async function applySettings(settings) {
  const normalized = normalizeSettings(settings);
  const epoch = ++statusEpoch;
  popupState.settings = normalized;

  const save = chrome.runtime.sendMessage({
    type: 'SET_SITE_SETTINGS',
    tabId: activeTabId,
    siteKey,
    settings: normalized,
    persist: true,
  }).then((reply) => reply?.ok === true, () => false);
  const push = activeTabId && popupState.eligible
    ? chrome.tabs.sendMessage(activeTabId, { type: 'APPLY_LIVE_SETTINGS', settings: normalized }).catch(() => {})
    : Promise.resolve();

  const [saved] = await Promise.all([save, push]);

  if (epoch !== statusEpoch) return;
  if (saved) {
    saveFailed = false;
    await refreshLiveStatus(epoch);
  } else {
    saveFailed = true;
    renderStatus({ state: 'error', tone: 'error', label: 'Error', reason: 'Could not save settings' });
  }
}

async function updateTabBypass(bypass) {
  if (!activeTabId) return;
  const epoch = ++statusEpoch;
  saveFailed = false;
  renderStatus(bypass
    ? { state: 'off', tone: 'off', label: 'Off', reason: 'Turning off.' }
    : { state: 'starting', tone: 'starting', label: 'Connecting', reason: 'Starting the effect.' });
  try {
    const state = await chrome.runtime.sendMessage({
      type: 'SET_TAB_BYPASS',
      tabId: activeTabId,
      bypass,
    });
    popupState.bypass = Boolean(state?.bypass);
    powerToggleEl.checked = !popupState.bypass;

    await refreshLiveStatus(epoch);
  } catch {
    powerToggleEl.checked = !popupState.bypass;
    if (epoch === statusEpoch) renderStatus({ state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for tab.' });
  }
}

async function refreshLiveStatus(epoch) {
  const owner = typeof epoch === 'number' ? epoch : statusEpoch;
  if (!popupState.eligible || !activeTabId) {
    if (owner === statusEpoch && !saveFailed) renderStatus({ state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for tab.' });
    return;
  }

  try {
    const live = await chrome.tabs.sendMessage(activeTabId, { type: 'GET_LIVE_STATUS' });
    if (owner !== statusEpoch || saveFailed) return;
    if (!live?.ok) {
      renderStatus({ state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for tab.' });
      return;
    }

    if (live.error) console.debug('[Slowed Reverb]', live.error);
    renderStatus(resolveStatus(live, popupState.settings));
  } catch {
    if (owner === statusEpoch && !saveFailed) renderStatus({ state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for tab.' });
  }
}

function renderStatus(view) {
  if (!view) return;
  statusTextEl.textContent = view.reason || view.label;
  if (!statusPillEl) return;
  statusPillEl.hidden = false;
  statusPillEl.textContent = view.label;
  statusPillEl.dataset.tone = view.tone;
  statusPillEl.dataset.state = view.state;
  rememberStatus(view);
}

function signatureOf(view) {
  return [view.state, view.tone, view.label, view.reason || ''].join('|');
}

function isValidCachedStatus(view) {
  return Boolean(view) && typeof view === 'object'
    && CACHED_STATES.has(view.state)
    && typeof view.tone === 'string'
    && typeof view.label === 'string';
}

async function loadCachedStatus() {
  const stored = await chrome.storage.local.get(POPUP_STATUS_KEY);
  return stored ? stored[POPUP_STATUS_KEY] : null;
}

function rememberStatus(view) {
  if (!view || view.state === 'starting') return;
  const signature = signatureOf(view);
  if (signature === cachedSignature) return;
  cachedSignature = signature;
  try {
    void Promise.resolve(chrome.storage.local.set({ [POPUP_STATUS_KEY]: view })).catch(() => {});
  } catch {}
}
