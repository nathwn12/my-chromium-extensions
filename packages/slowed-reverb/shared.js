(function (root, factory) {
  const api = factory();

  root.SlowedReverbShared = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const SUPPORTED_HOSTS = new Set(['music.youtube.com']);
  const DEFAULT_SETTINGS = {
    slow: 1,
    reverbIntensity: 0,
    volume: null,
    lockPitch: false,
  };

  function clampSlow(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_SETTINGS.slow;
    if (numeric < 0.6 || numeric > 1.3) return DEFAULT_SETTINGS.slow;
    return Math.round(numeric * 100) / 100;
  }

  function clampIntensity(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_SETTINGS.reverbIntensity;
    if (numeric < 0 || numeric > 1) return DEFAULT_SETTINGS.reverbIntensity;
    return Math.round(numeric * 100) / 100;
  }

  /**
   * A wheel volume is a whole percentage in player scale, so it clamps instead
   * of falling back to a default: 120 -> 100, -5 -> 0. Anything that is not a
   * number (or a numeric string) is "never set", not zero.
   */
  function clampVolume(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return Math.min(100, Math.max(0, Math.round(numeric)));
  }

  function clampLockPitch(value) {
    return value === true;
  }

  function normalizeSettings(raw) {
    const next = raw && typeof raw === 'object' ? raw : {};
    return {
      slow: clampSlow(Object.prototype.hasOwnProperty.call(next, 'slow') ? next.slow : DEFAULT_SETTINGS.slow),
      reverbIntensity: clampIntensity(
        Object.prototype.hasOwnProperty.call(next, 'reverbIntensity') ? next.reverbIntensity : DEFAULT_SETTINGS.reverbIntensity
      ),
      volume: clampVolume(Object.prototype.hasOwnProperty.call(next, 'volume') ? next.volume : DEFAULT_SETTINGS.volume),
      lockPitch: clampLockPitch(
        Object.prototype.hasOwnProperty.call(next, 'lockPitch') ? next.lockPitch : DEFAULT_SETTINGS.lockPitch
      ),
    };
  }

  function getDefaultSettings() {
    return normalizeSettings(DEFAULT_SETTINGS);
  }

  function extractHostname(url) {
    try { return new URL(url).hostname; } catch { return ''; }
  }

  function isSupportedHost(hostname) {
    return SUPPORTED_HOSTS.has(String(hostname || '').toLowerCase());
  }

  function isSupportedUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && isSupportedHost(parsed.hostname);
    } catch {
      return false;
    }
  }

  function formatRate(value) {
    return clampSlow(value).toFixed(2) + 'x';
  }

  function formatPercent(value) {
    return Math.round(clampIntensity(value) * 100) + '%';
  }

  function isNeutral(settings) {
    const normalized = normalizeSettings(settings);
    return normalized.slow === 1 && normalized.reverbIntensity === 0;
  }

  function friendlyStatus(live) {
    if (!live || typeof live !== 'object') return 'Waiting for tab';
    if (!live.eligible) return 'Waiting for tab';
    if (live.bypass) return 'Off';
    if (live.attachedCount > 0) return 'Active';
    return 'Waiting for media';
  }

  function shortReason(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    return text ? text.slice(0, 80) : '';
  }

  function resolveStatus(live, settings) {
    if (!live || typeof live !== 'object') {
      return { state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for tab.' };
    }
    if (live.error) {
      return { state: 'error', tone: 'error', label: 'Error', reason: shortReason(live.error) || 'Something went wrong.' };
    }
    if (live.bypass) {
      return { state: 'off', tone: 'off', label: 'Off', reason: 'Effect off for this tab.' };
    }
    if (live.eligible === false) {
      return { state: 'off', tone: 'off', label: 'Unsupported', reason: 'Waiting for a supported tab.' };
    }
    if (live.neutral === true || isNeutral(settings)) {
      return { state: 'active', tone: 'connected', label: 'Active', reason: 'Active' };
    }
    if (Number(live.attachedCount) > 0) {
      return { state: 'active', tone: 'connected', label: 'Active', reason: 'Active' };
    }
    if (Number(live.totalCount) > 0) {
      return { state: 'starting', tone: 'starting', label: 'Connecting', reason: 'Attaching to media.' };
    }
    return { state: 'waiting', tone: 'waiting', label: 'Waiting for media', reason: 'Waiting for media to play.' };
  }

  function storageGet(keys) {
    return chrome.storage.local.get(keys);
  }

  function storageSet(items) {
    return chrome.storage.local.set(items);
  }

  async function loadSiteState(siteKey) {
    const result = await storageGet('siteToggles');
    const toggles = result.siteToggles || {};
    return siteKey in toggles ? toggles[siteKey] : null;
  }

  async function saveSiteState(siteKey, enabled) {
    const result = await storageGet('siteToggles');
    const toggles = result.siteToggles || {};
    toggles[siteKey] = enabled;
    await storageSet({ siteToggles: toggles });
  }

  return {
    extractHostname,
    formatPercent,
    formatRate,
    friendlyStatus,
    resolveStatus,
    getDefaultSettings,
    isNeutral,
    isSupportedHost,
    isSupportedUrl,
    normalizeSettings,
    loadSiteState,
    saveSiteState,
  };
});
