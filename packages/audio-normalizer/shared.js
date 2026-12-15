(function (root, factory) {
  const api = factory();

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  /** @type {Record<string, unknown>} */ (root).TabNormalizerShared = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_GAIN_DB = 0;
  const MIN_GAIN_DB = -12;
  const MAX_GAIN_DB = 12;
  const GAIN_STEP_DB = 0.5;
  const DEFAULT_TARGET_LUFS = -16;
  const MIN_TARGET_LUFS = -23;
  const MAX_TARGET_LUFS = -11;
  const DEFAULT_CEILING_DB = -1;
  const MIN_CEILING_DB = -6;
  const MAX_CEILING_DB = -0.5;
  const GLOBAL_DEFAULT_KEY = 'globalDefaultEnabled';
  const GLOBAL_HOST_PERMISSION_ORIGINS = ['http://*/*', 'https://*/*'];
  const MULTI_LABEL_SUFFIXES = new Set([
    'co.uk', 'co.jp', 'com.au', 'com.br', 'com.mx', 'com.tr',
    'net.au', 'org.au', 'org.uk', 'ac.uk',
  ]);

  /**
   * The ONE site-family registry. A family is one product served from several
   * landing hosts: the root key holds the record, the member hosts are armed
   * by the same record, and members are matched as exact hosts (never as a
   * '*.' wildcard). Every consumer — dynamic registration, content-script
   * config read, hook diagnostics — derives from this list; none restates it.
   * `defaultExcluded` members are off unless the user enables them by name.
   */
  const SITE_FAMILIES = [
    { key: 'tiktok.com', members: ['m.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'], defaultTargetLufs: -16 },
    { key: 'x.com', members: ['twitter.com'], defaultTargetLufs: -16 },
    { key: 'reddit.com', members: ['old.reddit.com'], defaultTargetLufs: -16 },
    { key: 'facebook.com', members: ['m.facebook.com'], defaultTargetLufs: -16 },
    { key: 'youtube.com', members: ['m.youtube.com'], defaultExcluded: ['music.youtube.com'], defaultTargetLufs: -16 },
    { key: 'instagram.com', members: [], defaultTargetLufs: -16 },
    { key: 'twitch.tv', members: ['player.twitch.tv'], defaultTargetLufs: -16 },
    { key: 'vimeo.com', members: [], defaultTargetLufs: -16 },
    { key: 'dailymotion.com', members: [], defaultTargetLufs: -16 },
  ];

  function extractHostname(url) {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  }

  function normalizeHostname(hostname) {
    let normalized = String(hostname || '').trim().toLowerCase();
    if (!normalized) return '';

    if (/[^\x00-\x7F]/.test(normalized)) {
      try {
        normalized = new URL(`http://${normalized}`).hostname;
      } catch {}
    }

    const bracketedIpv6 = normalized.match(/^\[(.+)\](?::\d+)?$/);
    if (bracketedIpv6) {
      return bracketedIpv6[1].replace(/\.+$/, '');
    }

    const portless = /^[^:]+:\d+$/.test(normalized)
      ? normalized.replace(/:\d+$/, '')
      : normalized;
    return portless.replace(/\.+$/, '');
  }

  function getSiteKey(hostname) {
    return normalizeHostname(hostname).replace(/^www\./, '');
  }

  function getLegacySiteKey(hostname) {
    const normalized = normalizeHostname(hostname);
    if (!normalized) return '';

    if (normalized === 'localhost' || /^[\d.:]+$/.test(normalized)) {
      return normalized;
    }

    const parts = normalized.split('.').filter(Boolean);
    if (parts.length <= 2) {
      return normalized;
    }

    const suffix = parts.slice(-2).join('.');
    if (MULTI_LABEL_SUFFIXES.has(suffix)) {
      return parts.slice(-3).join('.');
    }

    return parts.slice(-2).join('.');
  }


  function clampGainDb(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_GAIN_DB;
    return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, Math.round(numeric / GAIN_STEP_DB) * GAIN_STEP_DB));
  }

  function clampTargetLufs(value, fallback) {
    const fallbackNumeric = Number(fallback);
    const resolvedFallback = Number.isFinite(fallbackNumeric)
      ? Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, Math.round(fallbackNumeric)))
      : DEFAULT_TARGET_LUFS;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return resolvedFallback;
    return Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, Math.round(numeric)));
  }

  function clampCeilingDb(value, fallback) {
    const fallbackNumeric = Number(fallback);
    const resolvedFallback = Number.isFinite(fallbackNumeric)
      ? Math.max(MIN_CEILING_DB, Math.min(MAX_CEILING_DB, Math.round(fallbackNumeric * 2) / 2))
      : DEFAULT_CEILING_DB;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return resolvedFallback;
    return Math.max(MIN_CEILING_DB, Math.min(MAX_CEILING_DB, Math.round(numeric * 2) / 2));
  }

  function defaultTargetLufsForSite(hostnameOrSiteKey) {
    const family = getSiteFamily(hostnameOrSiteKey);
    if (family && Number.isFinite(Number(family.defaultTargetLufs))) return clampTargetLufs(family.defaultTargetLufs);
    return DEFAULT_TARGET_LUFS;
  }

  function normalizeSiteSettings(value) {
    if (value === true) {
      return { enabled: true, gainDb: DEFAULT_GAIN_DB, targetLufs: DEFAULT_TARGET_LUFS, ceilingDb: DEFAULT_CEILING_DB };
    }

    const raw = value && typeof value === 'object' ? value : {};
    return {
      enabled: Boolean(raw.enabled),
      gainDb: clampGainDb(raw.gainDb),
      targetLufs: clampTargetLufs(raw.targetLufs),
      ceilingDb: clampCeilingDb(raw.ceilingDb),
    };
  }

  const SITE_KEY_PREFIX = 'site:';

  function siteStorageKey(siteKey) {
    const normalized = getSiteKey(siteKey);
    if (!normalized) return '';
    return SITE_KEY_PREFIX + normalized;
  }

  function wwwAliasSiteKey(siteKey) {
    const key = getSiteKey(siteKey);
    if (!key || key === 'localhost' || /^[\d.:]+$/.test(key)) return '';
    return 'www.' + key;
  }

  function wwwAliasStorageKey(siteKey) {
    const alias = wwwAliasSiteKey(siteKey);
    return alias ? SITE_KEY_PREFIX + alias : '';
  }

  function legacySiteStorageKey(siteKey) {
    const normalized = getLegacySiteKey(siteKey);
    if (!normalized) return '';
    return SITE_KEY_PREFIX + normalized;
  }

  function isSiteStorageKey(key) {
    return typeof key === 'string' && key.indexOf(SITE_KEY_PREFIX) === 0;
  }

  function hostMatchesSiteKey(hostname, siteKey) {
    const host = getSiteKey(hostname);
    const key = getSiteKey(siteKey);
    if (!host || !key) return false;
    return host === key || host.endsWith('.' + key);
  }

  function isHostExcluded(hostname, excludedKeys) {
    if (!Array.isArray(excludedKeys) || excludedKeys.length === 0) return false;
    for (const key of excludedKeys) {
      if (hostMatchesSiteKey(hostname, key)) return true;
    }
    return false;
  }

  /**
   * Resolve the site family a host belongs to: its root key equals a family
   * key or one of that family's member hosts (www- and subdomain-insensitive
   * on the member itself). Returns null for a host no family names.
   * @param {string} hostnameOrSiteKey
   * @returns {{ key: string, members: string[], defaultExcluded: string[], defaultTargetLufs: number } | null}
   */
  function getSiteFamily(hostnameOrSiteKey) {
    const host = getSiteKey(hostnameOrSiteKey);
    if (!host) return null;
    if (isSiteFamilyDefaultExcluded(host)) {
      return {
        key: host,
        members: [host],
        defaultExcluded: [],
        defaultTargetLufs: DEFAULT_TARGET_LUFS,
      };
    }
    for (const family of SITE_FAMILIES) {
      for (const member of [family.key].concat(family.members)) {
        if (host === member || host.endsWith('.' + member)) {
          return {
            key: family.key,
            members: [family.key].concat(family.members),
            defaultExcluded: (family.defaultExcluded || []).slice(),
            defaultTargetLufs: typeof family.defaultTargetLufs === 'number' ? family.defaultTargetLufs : DEFAULT_TARGET_LUFS,
          };
        }
      }
    }
    return null;
  }

  /**
   * The storage keys that may hold this host's record: its own canonical key
   * plus every family member's key, root first. Read-only fallback order.
   * @param {string} hostnameOrSiteKey
   */
  function siteFamilyStorageKeys(hostnameOrSiteKey) {
    const own = siteStorageKey(hostnameOrSiteKey);
    const family = getSiteFamily(hostnameOrSiteKey);
    if (!own || !family) return own ? [own] : [];
    const out = [own];
    const ownKey = siteKeyFromStorageKey(own);
    for (const member of family.members) {
      const key = siteStorageKey(member);
      if (!key || key === own) continue;
      if (siteKeyFromStorageKey(key) === ownKey) continue;
      out.push(key);
    }
    return out;
  }

  /**
   * True for a host the families exclude by default (music.youtube.com).
   * @param {string} hostnameOrSiteKey
   */
  function isSiteFamilyDefaultExcluded(hostnameOrSiteKey) {
    const host = getSiteKey(hostnameOrSiteKey);
    if (!host) return false;
    for (const family of SITE_FAMILIES) {
      for (const excluded of family.defaultExcluded || []) {
        if (host === excluded) return true;
      }
    }
    return false;
  }

  /**
   * The default-excluded family hosts that must stay out of a registration:
   * every family named by an enabled key, or by every host when the global
   * default is on, minus any host the user enabled by name.
   * @param {string[]} enabledSiteKeys
   * @param {{ globalDefault?: boolean }} [options]
   * @returns {string[]}
   */
  function siteFamilyDefaultExcludedHosts(enabledSiteKeys, options) {
    const globalDefault = Boolean(options && options.globalDefault);
    const enabled = new Set((enabledSiteKeys || []).map((key) => getSiteKey(key)).filter(Boolean));
    const out = [];
    for (const family of SITE_FAMILIES) {
      const excludes = family.defaultExcluded || [];
      if (excludes.length === 0) continue;
      const familyActive = globalDefault
        || enabled.has(family.key)
        || family.members.some((member) => enabled.has(member));
      if (!familyActive) continue;
      for (const host of excludes) {
        if (enabled.has(host)) continue;
        if (out.indexOf(host) === -1) out.push(host);
      }
    }
    return out;
  }

  function ancestorSiteKeys(hostname) {
    const host = getSiteKey(hostname);
    if (!host || /^[\d.:]+$/.test(host)) return [];
    const parts = host.split('.').filter(Boolean);
    const out = [];
    for (let i = 1; i < parts.length; i += 1) {
      const candidate = parts.slice(i).join('.');
      if (isKeepableAncestor(candidate)) out.push(candidate);
    }
    return out;
  }

  function isKeepableAncestor(siteKey) {
    const parts = siteKey.split('.').filter(Boolean);
    if (parts.length < 2) return false;
    return !(parts.length < 3 && MULTI_LABEL_SUFFIXES.has(parts.slice(-2).join('.')));
  }

  function normalizedHostMatchPattern(host, wildcard) {
    if (!host) return '';
    if (host === 'localhost' || /^[\d.]+$/.test(host)) {
      return `*://${host}/*`;
    }
    if (host.indexOf(':') !== -1) {
      return `*://[${host}]/*`;
    }
    return wildcard ? `*://*.${host}/*` : `*://${host}/*`;
  }

  function matchPatternFor(siteKey, wildcard) {
    return normalizedHostMatchPattern(getSiteKey(siteKey), wildcard);
  }

  function siteExcludeMatchPattern(siteKey) {
    return matchPatternFor(siteKey, true);
  }

  function siteHostMatchPattern(siteKey) {
    return matchPatternFor(siteKey, false);
  }

  function hostMatchPatternForHostname(hostname) {
    return normalizedHostMatchPattern(normalizeHostname(hostname), false);
  }

  function hostPermissionOriginsForSite(siteKey) {
    return siteHostMatchPatterns([siteKey]);
  }

  function patternsFor(siteKeys, builder) {
    const out = [];
    const seen = new Set();
    for (const key of siteKeys || []) {
      const pattern = builder(key);
      if (!pattern || seen.has(pattern)) continue;
      seen.add(pattern);
      out.push(pattern);
    }
    return out;
  }

  function siteExcludeMatchPatterns(siteKeys) {
    return patternsFor(siteKeys, siteExcludeMatchPattern);
  }

  /**
   * Exact-host match patterns for the given site keys: the key, its www alias,
   * and every family member host. Exact hosts only — no '*.' wildcard — so a
   * record never arms an unrelated subdomain.
   * @param {string[]} siteKeys
   */
  function siteHostMatchPatterns(siteKeys) {
    const out = [];
    const seen = new Set();
    for (const key of siteKeys || []) {
      const candidates = [key];
      const alias = wwwAliasSiteKey(key);
      if (alias) candidates.push(alias);
      const family = getSiteFamily(key);
      if (family) {
        for (const member of family.members) {
          if (candidates.indexOf(member) === -1) candidates.push(member);
        }
      }
      for (const candidate of candidates) {
        const pattern = normalizedHostMatchPattern(candidate, false);
        if (!pattern || seen.has(pattern)) continue;
        seen.add(pattern);
        out.push(pattern);
      }
    }
    return out;
  }

  function siteKeyFromStorageKey(key) {
    if (!isSiteStorageKey(key)) return '';
    return getSiteKey(key.slice(SITE_KEY_PREFIX.length));
  }

  /**
   * Normalize a per-site record. Ordering is last-accepted-write-wins: the
   * background applies an intent's fields to the live record and writes the
   * whole record back in one `set`; the later *arrival* wins, not the later
   * user action. `seq` is a durable per-site monotonic counter bumped on
   * every accepted write — audit and observability only, never an acceptance
   * gate; nothing is ever rejected on ordering grounds.
   * Accepted trade (deliberate): if two popups race the same field and one
   * message is delayed past a newer one, the later arrival wins rather than
   * the later action. There is no clock-free way to distinguish those; the
   * window is milliseconds between two simultaneously-open popups, and the
   * alternative (wall-clock per-field maxima) froze a field until the wall
   * clock caught up — potentially for years after a mistakenly future-dated
   * write — with no restart helping because the maxima persisted.
   * `mirror` is the popup-facing follower of `enabled` carried in the same
   * write so the two can never part across a crash. Legacy `at*` clock
   * fields are ignored when present and never written back.
   * @param {unknown} value
   * @param {string} [hostnameOrSiteKey]
   */
  function normalizeSiteRecord(value, hostnameOrSiteKey) {
    const raw = /** @type {Record<string, unknown>} */ (value && typeof value === 'object' ? value : {});
    const enabled = Boolean(raw.enabled);
    const seqRaw = Number(raw.seq);
    const seq = Number.isFinite(seqRaw) && seqRaw >= 0 ? Math.floor(seqRaw) : 0;
    const mirrorRaw = Object.prototype.hasOwnProperty.call(raw, 'mirror')
      ? raw.mirror
      : enabled;
    const siteHint = hostnameOrSiteKey
      || (typeof raw.siteKey === 'string' ? raw.siteKey : '')
      || (typeof raw.hostname === 'string' ? raw.hostname : '');
    return {
      enabled,
      gainDb: clampGainDb(raw.gainDb),
      targetLufs: clampTargetLufs(raw.targetLufs, defaultTargetLufsForSite(siteHint)),
      ceilingDb: clampCeilingDb(raw.ceilingDb),
      seq,
      mirror: Boolean(mirrorRaw),
      excluded: Boolean(raw.excluded),
      seen: Boolean(raw.seen) || enabled,
    };
  }

  /**
   * One-time legacy migration into a per-site record (in-memory only; the
   * caller persists the returned record with a single per-site `set`).
   * Rule: an explicit `siteToggles` boolean wins for `enabled` — it is the
   * surface the user actually toggled — repairing the pre-fix historical
   * diverge (mirror-off while settings-on). Afterwards the per-site key
   * exists and is preferred over legacy on every read, so a stale mirror
   * entry can never resurrect over newer truth and no separate marker is
   * needed. Legacy `activeSites` enables are honoured. Returns null when no
   * legacy entry exists for the site.
   * Lossless rule: legacy keys are NORMALISED before matching, so a
   * `www.`/sibling-subdomain key is found when reading the canonical key.
   * A user with only `siteSettings['www.youtube.com']` keeps gain when
   * reading `youtube.com`.
   * @param {Record<string, unknown>} siteSettings
   * @param {Record<string, boolean>} activeSites
   * @param {Record<string, unknown>} siteToggles
   * @param {string} hostnameOrSiteKey
   */
  function migrateLegacyToRecord(siteSettings, activeSites, siteToggles, hostnameOrSiteKey) {
    const siteKey = getSiteKey(hostnameOrSiteKey);
    if (!siteKey) return null;
    const legacyKey = getLegacySiteKey(hostnameOrSiteKey);
    const isolated = isSiteFamilyDefaultExcluded(siteKey);
    const toggles = siteToggles && typeof siteToggles === 'object' ? siteToggles : {};
    const settings = siteSettings && typeof siteSettings === 'object' ? siteSettings : {};
    const actives = activeSites && typeof activeSites === 'object' ? activeSites : {};
    let hasSettings = false;
    let hasToggle = false;
    let hasActive = false;
    /** @type {boolean | null} */
    let normalizedToggle = null;
    /** @type {boolean | null} */
    let legacyToggle = null;
    for (const [rawKey, value] of Object.entries(settings)) {
      try {
        if (getSiteKey(rawKey) === siteKey) { hasSettings = true; break; }
      } catch {}
    }
    if (!hasSettings && !isolated) {
      for (const [rawKey, value] of Object.entries(settings)) {
        try {
          if (getLegacySiteKey(rawKey) === legacyKey) { hasSettings = true; break; }
        } catch {}
      }
    }
    for (const [rawKey, value] of Object.entries(toggles)) {
      try {
        if (typeof value !== 'boolean') continue;
        if (getSiteKey(rawKey) === siteKey) {
          hasToggle = true;
          normalizedToggle = value;
        } else if (!isolated && normalizedToggle === null && getLegacySiteKey(rawKey) === legacyKey) {
          hasToggle = true;
          legacyToggle = value;
        }
      } catch {}
    }
    if (normalizedToggle === null && legacyToggle !== null) {
      normalizedToggle = legacyToggle;
    }
    for (const [rawKey, value] of Object.entries(actives)) {
      try {
        if (getSiteKey(rawKey) === siteKey && Boolean(value)) { hasActive = true; break; }
      } catch {}
    }
    if (!hasActive && !isolated) {
      for (const [rawKey, value] of Object.entries(actives)) {
        try {
          if (getLegacySiteKey(rawKey) === legacyKey && Boolean(value)) { hasActive = true; break; }
        } catch {}
      }
    }
    if (!hasSettings && !hasToggle && !hasActive) return null;
    const base = getSiteConfig(siteSettings, activeSites, siteKey);
    let enabled = base.enabled;
    if (hasToggle && normalizedToggle !== null) {
      enabled = Boolean(normalizedToggle);
    } else if (isolated && hasActive) {
      enabled = true;
    }
    return normalizeSiteRecord({
      enabled,
      gainDb: base.gainDb,
      targetLufs: base.targetLufs,
      ceilingDb: base.ceilingDb,
      seq: 0,
      mirror: enabled,
      seen: enabled,
    }, siteKey);
  }

  function migrateSiteSettings(siteSettings, activeSites) {
    const next = {};

    for (const [rawKey, config] of Object.entries(siteSettings || {})) {
      const siteKey = getLegacySiteKey(rawKey);
      if (!siteKey) continue;
      const prev = next[siteKey];
      if (!prev) {
        next[siteKey] = normalizeSiteSettings(config);
        continue;
      }
      if (config === true) {
        next[siteKey] = { ...prev, enabled: true };
        continue;
      }
      const raw = (config && typeof config === 'object' ? config : {});
      const merged = { ...prev };
      if (Object.prototype.hasOwnProperty.call(raw, 'enabled')) merged.enabled = Boolean(raw.enabled);
      if (Object.prototype.hasOwnProperty.call(raw, 'gainDb')) merged.gainDb = clampGainDb(raw.gainDb);
      if (Object.prototype.hasOwnProperty.call(raw, 'targetLufs')) merged.targetLufs = clampTargetLufs(raw.targetLufs);
      if (Object.prototype.hasOwnProperty.call(raw, 'ceilingDb')) merged.ceilingDb = clampCeilingDb(raw.ceilingDb);
      next[siteKey] = normalizeSiteSettings(merged);
    }

    for (const [rawKey, enabled] of Object.entries(activeSites || {})) {
      if (!enabled) continue;
      const siteKey = getLegacySiteKey(rawKey);
      if (!siteKey) continue;
      next[siteKey] = normalizeSiteSettings({
        ...next[siteKey],
        enabled: true,
      });
    }

    return next;
  }

  function getSiteConfig(siteSettings, activeSites, hostnameOrSiteKey) {
    const siteKey = getSiteKey(hostnameOrSiteKey);
    const legacyKey = getLegacySiteKey(hostnameOrSiteKey);
    const migrated = migrateSiteSettings(siteSettings, activeSites);

    if (!siteKey) {
      return { siteKey: '', enabled: false, gainDb: DEFAULT_GAIN_DB, targetLufs: DEFAULT_TARGET_LUFS, ceilingDb: DEFAULT_CEILING_DB };
    }

    const isolated = isSiteFamilyDefaultExcluded(siteKey);
    let rawConfig = isolated ? migrated[siteKey] : (migrated[siteKey] ?? migrated[legacyKey]);
    if (isolated) {
      for (const [rawKey, value] of Object.entries(siteSettings || {})) {
        if (getSiteKey(rawKey) !== siteKey) continue;
        if (value === true || (value && typeof value === 'object')) rawConfig = value;
      }
    }
    const base = normalizeSiteSettings(rawConfig);
    let explicitTarget;
    for (const [rawKey, value] of Object.entries(siteSettings || {})) {
      if (!value || typeof value !== 'object') continue;
      if (!Object.prototype.hasOwnProperty.call(value, 'targetLufs')) continue;
      if (getSiteKey(rawKey) === siteKey || (!isolated && getLegacySiteKey(rawKey) === legacyKey)) explicitTarget = value.targetLufs;
    }
    return {
      siteKey,
      ...base,
      targetLufs: clampTargetLufs(explicitTarget, defaultTargetLufsForSite(siteKey)),
    };
  }



  /**
   * What this frame should do now.
   *
   * `reserve` is the live-toggle path's only new verb: a host the user has
   * enabled before (`seen`) loads the MAIN-world hook at `document_start` even
   * while it is off, so a later enable can start in place. It starts nothing —
   * the hook is loaded, patched and idle, which is why the page plays
   * unprocessed and pays no audio-graph cost.
   * @param {{ enabled: boolean, injected: boolean, hookAlive: boolean, seen?: boolean }} state
   */
  function getContentAction({ enabled, injected, hookAlive, seen }) {
    if (!enabled) {
      if (injected) return 'stop';
      return seen ? 'reserve' : 'idle';
    }

    if (!injected || !hookAlive) {
      return 'inject';
    }

    return 'start';
  }

  function getPopupIndicator({ enabled, hookAlive, hookActive, lastError }) {
    if (enabled && lastError) {
      return 'red';
    }

    if (enabled && hookAlive && hookActive) {
      return 'green';
    }

    return 'gray';
  }


  function normalizeGlobalDefault(value) {
    return value === true;
  }

  function hasSiteOverride(record) {
    if (!record || typeof record !== 'object') return false;
    return record.enabled === true || record.seen === true;
  }

  function getEffectiveSiteEnabled(record, globalDefaultEnabled) {
    if (record && record.excluded === true) return false;
    if (hasSiteOverride(record)) return record.enabled === true;
    return normalizeGlobalDefault(globalDefaultEnabled);
  }

  function getSiteEffectiveEnabled(record, globalDefaultEnabled, hostnameOrSiteKey, ancestorExcluded) {
    if (ancestorExcluded === true) return false;
    if (record && record.excluded === true) return false;
    const host = hostnameOrSiteKey ? getSiteKey(hostnameOrSiteKey) : '';
    if (host && isSiteFamilyDefaultExcluded(host)) {
      return Boolean(record && record.enabled === true);
    }
    return getEffectiveSiteEnabled(record, globalDefaultEnabled);
  }

  return {
    DEFAULT_GAIN_DB,
    DEFAULT_TARGET_LUFS,
    MIN_TARGET_LUFS,
    MAX_TARGET_LUFS,
    DEFAULT_CEILING_DB,
    MIN_CEILING_DB,
    MAX_CEILING_DB,
    clampTargetLufs,
    clampCeilingDb,
    defaultTargetLufsForSite,
    getDefaultTargetLufs: defaultTargetLufsForSite,
    GLOBAL_DEFAULT_KEY,
    normalizeGlobalDefault,
    hasSiteOverride,
    getEffectiveSiteEnabled,
    getSiteEffectiveEnabled,
    clampGainDb,
    extractHostname,
    getSiteKey,
    getLegacySiteKey,
    migrateSiteSettings,
    getSiteConfig,
    getContentAction,
    getPopupIndicator,
    SITE_KEY_PREFIX,
    siteStorageKey,
    wwwAliasStorageKey,
    legacySiteStorageKey,
    isSiteStorageKey,
    siteKeyFromStorageKey,
    hostMatchesSiteKey,
    isHostExcluded,
    SITE_FAMILIES,
    getSiteFamily,
    siteFamilyStorageKeys,
    isSiteFamilyDefaultExcluded,
    siteFamilyDefaultExcludedHosts,
    ancestorSiteKeys,
    siteExcludeMatchPattern,
    siteExcludeMatchPatterns,
    siteHostMatchPattern,
    siteHostMatchPatterns,
    hostMatchPatternForHostname,
    hostPermissionOriginsForSite,
    GLOBAL_HOST_PERMISSION_ORIGINS,
    normalizeSiteRecord,
    migrateLegacyToRecord,

  };
});
