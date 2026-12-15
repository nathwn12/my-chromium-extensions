importScripts('shared.js');

const backgroundShared = self.TabNormalizerShared;

const INJECTABLE_FILES = ['shared.js', 'content-script.js'];
const CONTENT_SCRIPT_ID = 'tab-normalizer-content-script';
const PAGE_HOOK_SCRIPT_ID = 'tab-normalizer-page-hook';
const SUPPORTED_PROTOCOL_PATTERN = /^https?:$/i;
const RESTRICTED_URL_PATTERN = /^(chrome|chrome-extension|devtools|edge|about):/i;
const WEBSTORE_URL_PATTERN = /^https?:\/\/(chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)\b/i;
const PENDING_SESSION_KEY = 'tnPendingSessions';
const PENDING_SESSION_VERSION = 1;
/** @type {Map<string, unknown>} */
const fallbackSessionData = new Map();
const fallbackSessionArea = {
  /** @param {string | string[] | null | undefined} key */
  async get(key) {
    if (key === null || key === undefined) return Object.fromEntries(fallbackSessionData);
    if (Array.isArray(key)) return Object.fromEntries(key.map((k) => [k, fallbackSessionData.get(k)]));
    return { [key]: fallbackSessionData.get(key) };
  },
  /** @param {Record<string, unknown>} items */
  async set(items) {
    for (const [key, value] of Object.entries(items)) {
      fallbackSessionData.set(key, JSON.parse(JSON.stringify(value)));
    }
  },
  /** @param {string | string[]} key */
  async remove(key) {
    for (const k of (Array.isArray(key) ? key : [key])) fallbackSessionData.delete(k);
  },
};

function sessionArea() {
  const area = chrome.storage && chrome.storage.session;
  return area && typeof area.get === 'function' && typeof area.set === 'function'
    ? area
    : fallbackSessionArea;
}

/** @type {Record<string, unknown> | null} */
let cachedStorageSnapshot = null;
let cachedStorageGeneration = -1;
let storageGeneration = 0;

function invalidateStorageSnapshot() {
  cachedStorageSnapshot = null;
  storageGeneration += 1;
}

/** @returns {Promise<Record<string, unknown>>} */
async function readStorageSnapshot() {
  if (!cachedStorageSnapshot || cachedStorageGeneration !== storageGeneration) {
    cachedStorageSnapshot = /** @type {Record<string, unknown>} */ (await chrome.storage.local.get(null));
    cachedStorageGeneration = storageGeneration;
  }
  return cachedStorageSnapshot;
}

/** @type {Promise<unknown>} */
let storageWriteChain = Promise.resolve();
/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function withStorageWrite(task) {
  const run = storageWriteChain.then(task, task);
  storageWriteChain = run.then(invalidateStorageSnapshot, invalidateStorageSnapshot);
  return run;
}

/** @returns {Promise<boolean>} */
async function readGlobalDefault() {
  const all = await readStorageSnapshot();
  return backgroundShared.normalizeGlobalDefault(all[backgroundShared.GLOBAL_DEFAULT_KEY]);
}

const SITE_SEQ_KEY = 'siteSeq';

/**
 * Read the stored per-site record, preferring the per-site key.
 * @param {string} siteKey normalized site key
 * @returns {Promise<{ record: { enabled: boolean, gainDb: number, targetLufs: number, ceilingDb: number, seq: number, mirror: boolean, excluded: boolean, seen: boolean }, fromLegacy: boolean }>}
 */
async function readSiteRecord(siteKey) {
  const perKey = backgroundShared.siteStorageKey(siteKey);
  const wwwPerKey = backgroundShared.wwwAliasStorageKey(siteKey);
  const stored = await chrome.storage.local.get([
    perKey,
    wwwPerKey,
    'activeSites',
    'siteSettings',
    'siteToggles',
    SITE_SEQ_KEY,
  ]);
  const existing = stored[perKey];
  if (existing && typeof existing === 'object') {
    return { record: backgroundShared.normalizeSiteRecord(existing, siteKey), fromLegacy: false };
  }
  const wwwExisting = wwwPerKey && wwwPerKey !== perKey ? stored[wwwPerKey] : undefined;
  if (wwwExisting && typeof wwwExisting === 'object') {
    return { record: backgroundShared.normalizeSiteRecord(wwwExisting, siteKey), fromLegacy: true };
  }
  const legacyPerKey = backgroundShared.legacySiteStorageKey(siteKey);
  if (legacyPerKey && legacyPerKey !== perKey && !backgroundShared.isSiteFamilyDefaultExcluded(siteKey)) {
    const legacyStored = await chrome.storage.local.get([legacyPerKey]);
    const legacyExisting = legacyStored[legacyPerKey];
    if (legacyExisting && typeof legacyExisting === 'object') {
      return { record: backgroundShared.normalizeSiteRecord(legacyExisting, siteKey), fromLegacy: true };
    }
  }
  const migrated = backgroundShared.migrateLegacyToRecord(
    /** @type {Record<string, unknown>} */ (stored.siteSettings || {}),
    /** @type {Record<string, unknown>} */ (stored.activeSites || {}),
    /** @type {Record<string, unknown>} */ (stored.siteToggles || {}),
    siteKey,
  );
  if (migrated) {
    const legacySeq = /** @type {Record<string, unknown>} */ (stored[SITE_SEQ_KEY] || {});
    const seqNum = Number(legacySeq[siteKey]);
    if (Number.isFinite(seqNum) && seqNum > migrated.seq) {
      migrated.seq = Math.floor(seqNum);
    }
    return { record: migrated, fromLegacy: true };
  }
  return {
    record: backgroundShared.normalizeSiteRecord({ enabled: false, seq: 0, mirror: false }, siteKey),
    fromLegacy: false,
  };
}

/**
 * Persist one per-site record with a SINGLE `set` carrying a SINGLE
 * @param {string} siteKey normalized site key
 * @param {{ enabled: boolean, gainDb: number, targetLufs?: number, ceilingDb?: number, seq: number, mirror: boolean, excluded?: boolean }} record
 */
async function writeSiteRecord(siteKey, record) {
  const perKey = backgroundShared.siteStorageKey(siteKey);
  await chrome.storage.local.set({
    [perKey]: backgroundShared.normalizeSiteRecord(record, siteKey),
  });
}

const RELOAD_NOTICE_MESSAGE = 'Enabled. Reload applies this.';

function tnHookControl(action, payload) {
  const entry = /** @type {any} */ (globalThis).__tnHookV6;
  if (typeof entry !== 'function') {
    return { ok: false, alive: false, active: false, error: 'No hook in this frame.' };
  }
  try {
    return entry(action, payload);
  } catch (e) {
    return { ok: false, alive: false, active: false, error: String((e && e.message) || e) };
  }
}

function tnHookTeardownAll(mode) {
  const entry = /** @type {any} */ (globalThis).__tnHookV6;
  if (typeof entry !== 'function') return { ok: true, stopped: 0 };
  try {
    entry(mode === 'destroy' ? 'destroy' : 'stop', null);
  } catch {}
  return { ok: true, stopped: 1 };
}

/**
 * Control a single frame's hook.
 * @param {number} tabId
 * @param {number} frameId
 * @param {string} action
 * @param {Record<string, unknown>} payload
 */
async function controlHookFrame(tabId, frameId, action, payload) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: tnHookControl,
      args: [action, payload || {}],
      world: 'MAIN',
    });
    const result = (results || [])
      .map((entry) => entry && entry.result)
      .find((value) => value && typeof value === 'object');
    if (!result) return { ok: false, alive: false, active: false, error: 'No hook in this frame.' };
    return result;
  } catch (e) {
    return { ok: false, alive: false, active: false, error: String((e && e.message) || e) };
  }
}

/**
 * Worker-driven teardown for every frame of a tab, used when exclusion must
 * @param {number} tabId
 * @param {'stop'|'destroy'} mode
 */
async function teardownTabHook(tabId, mode) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: tnHookTeardownAll,
      args: [mode],
      world: 'MAIN',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Teardown for every open tab whose host is the key or one of its descendants.
 * @param {string} siteKey
 * @param {{ includeDescendants?: boolean, mode?: 'stop'|'destroy' }} [options]
 */
async function teardownHooksForSite(siteKey, options = {}) {
  if (!siteKey) return;
  const includeDescendants = options.includeDescendants === true;
  const mode = options.mode === 'stop' ? 'stop' : 'destroy';
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (!tab.id) continue;
    const tabKey = getTabSiteKey(tab);
    if (!tabKey) continue;
    const isolatedTab = backgroundShared.isSiteFamilyDefaultExcluded(tabKey) && tabKey !== siteKey;
    const matches = tabKey === siteKey
      || (includeDescendants && backgroundShared.hostMatchesSiteKey(tabKey, siteKey) && (mode === 'destroy' || !isolatedTab));
    if (!matches) continue;
    await teardownTabHook(tab.id, mode);
  }
}

/**
 * Exclusion outranks everything else: an excluded site is inactive whatever
 * `enabled`, browser site access, or a transient session override says.
 * The rule is the host's own record OR any parent host's (`h === key ||
 * h.endsWith('.' + key)`), so excluding `tiktok.com` also covers
 * `www.tiktok.com`. Parents include the bare one (`com`, `localhost`).
 *
 * FAIL CLOSED: a storage read error, or a host that cannot be resolved at all,
 * answers "blocked" — an unknown truth is never permission to inject.
 * @param {string} siteKey
 * @returns {Promise<boolean>} true when the host must stay inactive
 */
async function isSiteBlocked(siteKey) {
  if (!siteKey) return true;
  const keys = [siteKey]
    .concat(backgroundShared.ancestorSiteKeys(siteKey))
    .map((key) => backgroundShared.siteStorageKey(key))
    .filter(Boolean);
  let stored;
  try {
    stored = await chrome.storage.local.get(keys);
  } catch {
    return true;
  }
  return keys.some((key) => {
    const value = stored[key];
    return Boolean(value && typeof value === 'object' && 'excluded' in value && value.excluded === true);
  });
}

/**
 * The host keys that are currently excluded, as one read.
 * @returns {Promise<{ ok: boolean, hosts: string[] }>}
 */
async function readExcludedHosts() {
  try {
    const all = /** @type {Record<string, unknown>} */ (await readStorageSnapshot());
    const records = collectPerSiteRecords(all);
    /** @type {string[]} */
    const hosts = [];
    for (const [siteKey, record] of records) {
      if (record.excluded) hosts.push(siteKey);
    }
    const globalDefault = backgroundShared.normalizeGlobalDefault(all[backgroundShared.GLOBAL_DEFAULT_KEY]);
    const activeRecords = [];
    for (const [siteKey, record] of records) {
      if (record.enabled || record.seen) activeRecords.push(siteKey);
    }
    for (const host of backgroundShared.siteFamilyDefaultExcludedHosts(activeRecords, { globalDefault })) {
      if (hosts.indexOf(host) === -1) hosts.push(host);
    }
    return { ok: true, hosts };
  } catch {
    return { ok: false, hosts: [] };
  }
}

/**
 * The frame gate.
 * @param {string[]} excludedHosts
 */
function installFrameGate(excludedHosts) {
  const host = String((typeof location !== 'undefined' && location.hostname) || '')
    .toLowerCase()
    .replace(/\.+$/, '');
  const hosts = Array.isArray(excludedHosts) ? excludedHosts.slice() : [];
  const excluded = Boolean(host) && hosts.some(
    (key) => key === host || host.endsWith('.' + key),
  );
  const hookAlive = typeof globalThis.__tnHookV6 === 'function';
  const report = {
    host, excluded, hookAlive,
    present: Boolean(globalThis.__tabNormalizerContentScriptV5),
  };
  try {
    if (!hookAlive) {
      try { delete globalThis.__tnHookV6; } catch {}
    }
    globalThis.__tabNormalizerExclusionCache = { hosts };
    globalThis.__tabNormalizerFrameGate = report;
  } catch {}
  return report;
}

/**
 * Run {@link installFrameGate} in the given frames.
 * @param {chrome.scripting.InjectionTarget} target
 * @param {'ISOLATED'|'MAIN'} world
 * @returns {Promise<{ ok: boolean, error?: string, frames: Array<{ frameId?: number, host?: string, excluded?: boolean, present?: boolean }> }>}
 */
async function injectFrameGate(target, world) {
  const excluded = await readExcludedHosts();
  if (!excluded.ok) {
    return { ok: false, error: 'Exclusion state unavailable; injection refused.', frames: [] };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target,
      func: installFrameGate,
      args: [excluded.hosts],
      world,
    });
    const frames = (results || [])
      .filter((entry) => entry && entry.result && typeof entry.result === 'object')
      .map((entry) => ({ frameId: entry.frameId, ...entry.result }));
    return { ok: true, frames };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), frames: [] };
  }
}

/**
 * Extract the field-level intent from a SET_SITE_STATE message.
 * @param {Record<string, unknown>} message
 */
function extractIntentSet(message) {
  const rawSet = /** @type {unknown} */ (message.set);
  if (rawSet && typeof rawSet === 'object') {
    const src = /** @type {Record<string, unknown>} */ (rawSet);
    /** @type {Record<string, unknown>} */
    const out = {};
    if (Object.prototype.hasOwnProperty.call(src, 'enabled')) out.enabled = Boolean(src.enabled);
    if (Object.prototype.hasOwnProperty.call(src, 'gainDb')) out.gainDb = backgroundShared.clampGainDb(src.gainDb);
    if (Object.prototype.hasOwnProperty.call(src, 'targetLufs')) out.targetLufs = backgroundShared.clampTargetLufs(src.targetLufs);
    if (Object.prototype.hasOwnProperty.call(src, 'ceilingDb')) out.ceilingDb = backgroundShared.clampCeilingDb(src.ceilingDb);
    if (Object.prototype.hasOwnProperty.call(src, 'excluded')) out.excluded = Boolean(src.excluded);
    return out;
  }
  /** @type {Record<string, unknown>} */
  const legacy = {};
  if (Object.prototype.hasOwnProperty.call(message, 'enabled')) legacy.enabled = Boolean(message.enabled);
  if (Object.prototype.hasOwnProperty.call(message, 'gainDb')) legacy.gainDb = backgroundShared.clampGainDb(message.gainDb);
  if (Object.prototype.hasOwnProperty.call(message, 'targetLufs')) legacy.targetLufs = backgroundShared.clampTargetLufs(message.targetLufs);
  if (Object.prototype.hasOwnProperty.call(message, 'ceilingDb')) legacy.ceilingDb = backgroundShared.clampCeilingDb(message.ceilingDb);
  if (Object.prototype.hasOwnProperty.call(message, 'excluded')) legacy.excluded = Boolean(message.excluded);
  return legacy;
}

async function migrateActiveSitesOnce() {
  return withStorageWrite(async () => {
    const stored = await chrome.storage.local.get({ activeSites: {}, siteSettings: {}, siteToggles: {}, siteSeq: {} });
    const activeSites = /** @type {Record<string, unknown>} */ (stored.activeSites || {});
    const activeKeys = Object.keys(activeSites).filter((k) => Boolean(activeSites[k]));
    if (activeKeys.length === 0) return { changed: false };
    /** @type {string[]} */
    const consumed = [];
    for (const rawKey of activeKeys) {
      const siteKey = backgroundShared.getSiteKey(rawKey);
      if (!siteKey) continue;
      const perKey = backgroundShared.siteStorageKey(siteKey);
      const existing = await chrome.storage.local.get([perKey]);
      const migrated = backgroundShared.migrateLegacyToRecord(
        /** @type {Record<string, unknown>} */ (stored.siteSettings || {}),
        /** @type {Record<string, unknown>} */ (stored.activeSites || {}),
        /** @type {Record<string, unknown>} */ (stored.siteToggles || {}),
        siteKey,
      );
      if (existing[perKey] && typeof existing[perKey] === 'object') {
        if (!migrated) continue;
        const cur = backgroundShared.normalizeSiteRecord(existing[perKey], siteKey);
        if (cur.enabled !== migrated.enabled
          || cur.gainDb !== migrated.gainDb) continue;
        consumed.push(rawKey);
        continue;
      }
      if (migrated) {
        const legacySeq = /** @type {Record<string, unknown>} */ (stored.siteSeq || {});
        const seqNum = Number(legacySeq[siteKey]);
        if (Number.isFinite(seqNum) && seqNum > migrated.seq) {
          migrated.seq = Math.floor(seqNum);
        }
        await chrome.storage.local.set({ [perKey]: migrated });
        consumed.push(rawKey);
      }
    }
    if (consumed.length === 0) return { changed: false };
    const nextActives = { ...activeSites };
    for (const k of consumed) delete nextActives[k];
    await chrome.storage.local.set({ activeSites: nextActives });
    return { changed: true };
  });
}

function canAccessTabUrl(url) {
  if (typeof url !== 'string' || !url || RESTRICTED_URL_PATTERN.test(url) || WEBSTORE_URL_PATTERN.test(url)) {
    return false;
  }

  try {
    return SUPPORTED_PROTOCOL_PATTERN.test(new URL(url).protocol);
  } catch {
    return false;
  }
}

// Host permissions are optional and requested at enable time; every check
// fails closed when the API is unavailable or the grant is missing.
async function hasHostPermission(origin) {
  const api = chrome.permissions;
  if (!api || typeof api.contains !== 'function' || !origin) return false;
  try {
    return Boolean(await api.contains({ origins: [origin] }));
  } catch {
    return false;
  }
}

async function hasAllHostPermissions(origins) {
  if (!Array.isArray(origins) || origins.length === 0) return false;
  for (const origin of origins) {
    if (!(await hasHostPermission(origin))) return false;
  }
  return true;
}

async function requestHostPermissions(origins) {
  const api = chrome.permissions;
  if (!api || typeof api.request !== 'function' || !Array.isArray(origins) || origins.length === 0) return false;
  try {
    return Boolean(await api.request({ origins: origins.slice() }));
  } catch (e) {
    console.warn('[bg] host permission request failed:', String(e));
    return false;
  }
}

async function ensureHostPermissions(origins) {
  if (await hasAllHostPermissions(origins)) return true;
  const granted = await requestHostPermissions(origins);
  return granted && hasAllHostPermissions(origins);
}

async function tabHostPermissionGranted(tab) {
  const host = backgroundShared.extractHostname(tab?.url || '');
  const pattern = host ? backgroundShared.hostMatchPatternForHostname(host) : '';
  return hasHostPermission(pattern);
}


/**
 * Every per-site record in storage, keyed by site key (full hostname).
 * @param {Record<string, unknown>} all
 */
function collectPerSiteRecords(all) {
  /** @type {Map<string, { enabled: boolean, gainDb: number, targetLufs: number, ceilingDb: number, seq: number, mirror: boolean, excluded: boolean, seen: boolean }>} */
  const records = new Map();
  for (const [key, value] of Object.entries(all || {})) {
    if (!backgroundShared.isSiteStorageKey(key) || !value || typeof value !== 'object') continue;
    const siteKey = backgroundShared.siteKeyFromStorageKey(key);
    if (!siteKey) continue;
    records.set(siteKey, backgroundShared.normalizeSiteRecord(value, siteKey));
  }
  return records;
}

/**
 * Legacy-only enables: a site switched on before per-site records existed and
 * @param {Record<string, unknown>} all
 * @param {Map<string, unknown>} records
 */
function collectLegacyEnabledSiteKeys(all, records) {
  /** @type {Set<string>} */
  const out = new Set();
  const siteSettings = /** @type {Record<string, unknown>} */ ((all && all.siteSettings) || {});
  const activeSites = /** @type {Record<string, unknown>} */ ((all && all.activeSites) || {});
  const siteToggles = /** @type {Record<string, unknown>} */ ((all && all.siteToggles) || {});
  /** @type {Set<string>} */
  const candidates = new Set();
  for (const raw of Object.keys(siteSettings)) {
    const k = backgroundShared.getSiteKey(raw);
    if (k) candidates.add(k);
  }
  for (const [raw, value] of Object.entries(activeSites)) {
    if (!value) continue;
    const k = backgroundShared.getSiteKey(raw);
    if (k) candidates.add(k);
  }
  for (const [raw, value] of Object.entries(siteToggles)) {
    if (typeof value !== 'boolean') continue;
    const k = backgroundShared.getSiteKey(raw);
    if (k) candidates.add(k);
  }
  for (const candidate of candidates) {
    if (records.has(candidate)) continue;
    const migrated = backgroundShared.migrateLegacyToRecord(siteSettings, activeSites, siteToggles, candidate);
    if (migrated && migrated.enabled) out.add(candidate);
  }
  return out;
}

/**
 * The content-script registration implied by stored truth.
 * @returns {Promise<{ matches: string[], excludeMatches: string[], seq: number }>}
 */
async function deriveContentScriptRegistration() {
  const all = /** @type {Record<string, unknown>} */ (await readStorageSnapshot());
  const globalDefault = backgroundShared.normalizeGlobalDefault(all[backgroundShared.GLOBAL_DEFAULT_KEY]);
  const records = collectPerSiteRecords(all);
  /** @type {string[]} */
  const excludedHosts = [];
  /** @type {string[]} */
  const activeRecords = [];
  for (const [siteKey, record] of records) {
    if (record.excluded) excludedHosts.push(siteKey);
    else if (record.enabled || record.seen) activeRecords.push(siteKey);
  }
  const legacyKeys = collectLegacyEnabledSiteKeys(all, records);
  for (const host of backgroundShared.siteFamilyDefaultExcludedHosts(activeRecords.concat(Array.from(legacyKeys)), { globalDefault })) {
    if (excludedHosts.indexOf(host) === -1) excludedHosts.push(host);
  }
  const isCoveredByExclusion = (siteKey) => backgroundShared.isHostExcluded(siteKey, excludedHosts);

  /** @type {string[]} */
  const exactActive = [];
  for (const [siteKey, record] of records) {
    if (record.excluded || !(record.enabled || record.seen)) continue;
    if (isCoveredByExclusion(siteKey)) continue;
    exactActive.push(siteKey);
  }
  /** @type {string[]} */
  const legacyWildcard = [];
  /** @type {string[]} */
  const legacyExact = [];
  for (const siteKey of legacyKeys) {
    if (isCoveredByExclusion(siteKey)) continue;
    const wouldOverlap = excludedHosts.some((excludedKey) => (
      excludedKey !== siteKey && backgroundShared.hostMatchesSiteKey(excludedKey, siteKey)
    ));
    (wouldOverlap ? legacyExact : legacyWildcard).push(siteKey);
  }
  const scopedMatches = backgroundShared.siteHostMatchPatterns(exactActive)
    .concat(backgroundShared.siteHostMatchPatterns(legacyExact))
    .concat(backgroundShared.siteExcludeMatchPatterns(legacyWildcard));
  let matches = scopedMatches;
  if (globalDefault) {
    const grantedHttp = await hasHostPermission('http://*/*');
    const grantedHttps = await hasHostPermission('https://*/*');
    matches = grantedHttp && grantedHttps
      ? ['*://*/*']
      : grantedHttps
        ? ['https://*/*']
        : grantedHttp
          ? ['http://*/*']
          : [];
  } else {
    const granted = [];
    for (const pattern of scopedMatches) {
      if (await hasHostPermission(pattern)) granted.push(pattern);
    }
    matches = granted;
  }
  const excludedPatterns = globalDefault
    ? backgroundShared.siteExcludeMatchPatterns(
      excludedHosts.concat(['chrome.google.com', 'microsoftedge.microsoft.com']),
    )
    : backgroundShared.siteExcludeMatchPatterns(excludedHosts);
  let seq = 0;
  for (const record of records.values()) {
    if (Number.isFinite(record.seq) && record.seq > seq) seq = record.seq;
  }
  return {
    matches,
    excludeMatches: excludedPatterns,
    seq,
  };
}

/**
 * Does the descriptor the browser actually holds already say what the records
 * @param {chrome.scripting.RegisteredContentScript|null} current
 * @param {chrome.scripting.RegisteredContentScript} wanted
 */
function registrationMatchesDerivation(current, wanted) {
  if (!current) return false;
  const sorted = (list) => Array.from(new Set(list || [])).sort();
  if (!Array.isArray(current.js) || current.js.join('|') !== (wanted.js || []).join('|')) return false;
  if (sorted(current.matches).join('|') !== sorted(wanted.matches).join('|')) return false;
  if (sorted(current.excludeMatches).join('|') !== sorted(wanted.excludeMatches).join('|')) return false;
  if (current.runAt !== wanted.runAt) return false;
  if (current.allFrames !== wanted.allFrames) return false;
  const currentWorld = current.world || 'ISOLATED';
  const wantedWorld = wanted.world || 'ISOLATED';
  if (currentWorld !== wantedWorld) return false;
  const currentFallback = typeof current.matchOriginAsFallback === 'boolean'
    ? current.matchOriginAsFallback : false;
  const wantedFallback = typeof wanted.matchOriginAsFallback === 'boolean'
    ? wanted.matchOriginAsFallback : false;
  if (currentFallback !== wantedFallback) return false;
  const currentPersist = typeof current.persistAcrossSessions === 'boolean'
    ? current.persistAcrossSessions : true;
  const wantedPersist = typeof wanted.persistAcrossSessions === 'boolean'
    ? wanted.persistAcrossSessions : true;
  if (currentPersist !== wantedPersist) return false;
  return true;
}

/**
 * One registration pass. Runs INSIDE the chain: derivation is re-done here, the
 * last applied `seq` is checked, and the write happens before the lock is
 * released, so an older read cannot install a stale persistent descriptor.
 *
 * The remaining two layers (the content-script gate and the background's own
 * injection refusal) still hold, so registration trouble degrades the extension
 * rather than breaking it outright. What it must never do is keep a descriptor
 * the records contradict.
 *
 * FAIL CLOSED: when the write that would correct a descriptor rejects, the
 * descriptor is dropped before the error is rethrown. An uncorrectable
 * registration must never keep matching a host the records exclude; the bounded
 * retry (and the next wake) rebuild it.
 */
async function applyRegistrationOnce() {
  if (!chrome.scripting || typeof chrome.scripting.registerContentScripts !== 'function') return;
  let derived = await deriveContentScriptRegistration();
  if (derived.seq < lastAppliedRegistrationSeq) {
    invalidateStorageSnapshot();
    const confirmed = await deriveContentScriptRegistration();
    if (confirmed.seq < lastAppliedRegistrationSeq) {
      derived = confirmed;
    } else {
      return;
    }
  }
  const { matches, excludeMatches } = derived;
  /** @type {chrome.scripting.RegisteredContentScript[]} */
  const descriptors = [
    {
      id: CONTENT_SCRIPT_ID,
      js: INJECTABLE_FILES,
      matches,
      excludeMatches,
      runAt: 'document_start',
      allFrames: true,
      matchOriginAsFallback: true,
      world: 'ISOLATED',
      persistAcrossSessions: true,
    },
    {
      id: PAGE_HOOK_SCRIPT_ID,
      js: ['page-hook.js'],
      matches,
      excludeMatches,
      runAt: 'document_start',
      allFrames: true,
      matchOriginAsFallback: true,
      world: 'MAIN',
      persistAcrossSessions: true,
    },
  ];
  /** @type {string[]} */
  const descriptorIds = descriptors.map((entry) => entry.id);
  const existing = typeof chrome.scripting.getRegisteredContentScripts === 'function'
    ? await chrome.scripting.getRegisteredContentScripts({ ids: descriptorIds })
    : [];
  /** @type {Map<string, chrome.scripting.RegisteredContentScript>} */
  const byId = new Map();
  for (const entry of existing || []) {
    if (entry && entry.id) byId.set(entry.id, entry);
  }
  if (matches.length === 0) {
    const known = typeof chrome.scripting.getRegisteredContentScripts === 'function'
      ? existing.length > 0
      : true;
    if (known) await chrome.scripting.unregisterContentScripts({ ids: descriptorIds });
    lastAppliedRegistrationSeq = derived.seq;
    registrationRetryCount = 0;
    return;
  }
  /** @type {chrome.scripting.RegisteredContentScript[]} */
  const toRegister = [];
  /** @type {chrome.scripting.RegisteredContentScript[]} */
  const toUpdate = [];
  for (const descriptor of descriptors) {
    if (registrationMatchesDerivation(byId.get(descriptor.id) || null, descriptor)) continue;
    (byId.has(descriptor.id) ? toUpdate : toRegister).push(descriptor);
  }
  if (toRegister.length === 0 && toUpdate.length === 0) {
    lastAppliedRegistrationSeq = derived.seq;
    registrationRetryCount = 0;
    return;
  }
  try {
    if (toRegister.length > 0) await chrome.scripting.registerContentScripts(toRegister);
    if (toUpdate.length > 0) await chrome.scripting.updateContentScripts(toUpdate);
  } catch (error) {
    let removalError = null;
    try {
      if (typeof chrome.scripting.unregisterContentScripts === 'function') {
        await chrome.scripting.unregisterContentScripts({ ids: descriptorIds });
      }
    } catch (e) {
      removalError = e;
    }
    if (removalError && !registrationRemovalFailureReported) {
      registrationRemovalFailureReported = true;
      console.error(
        '[bg] REGISTRATION STUCK: the content-script descriptors could not be updated and could not be removed,'
        + ' so they may still match an excluded host until a later worker wake repairs them.',
        String(error),
        String(removalError),
      );
    }
    throw error;
  }
  lastAppliedRegistrationSeq = derived.seq;
  registrationRetryCount = 0;
  registrationRemovalFailureReported = false;
}

async function runRegistrationPass() {
  try {
    await applyRegistrationOnce();
  } catch (e) {
    console.warn('[bg] content-script registration failed, will retry:', String(e));
    scheduleRegistrationRetry();
  }
}

function syncContentScriptRegistration() {
  const run = registrationChain.then(runRegistrationPass, runRegistrationPass);
  registrationChain = run.catch(() => {});
  return run;
}

function scheduleRegistrationRetry() {
  if (registrationRetryTimer) return;
  if (registrationRetryCount >= REGISTRATION_RETRY_MAX) return;
  const delay = REGISTRATION_RETRY_BASE_MS * Math.pow(2, registrationRetryCount);
  registrationRetryCount += 1;
  registrationRetryTimer = setTimeout(() => {
    registrationRetryTimer = null;
    void syncContentScriptRegistration();
  }, delay);
}

/** @type {ReturnType<typeof setTimeout> | null} */
let registrationSyncTimer = null;
/** @type {Promise<unknown>} */
let registrationChain = Promise.resolve();
let lastAppliedRegistrationSeq = -1;
let registrationRetryCount = 0;
let registrationRemovalFailureReported = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let registrationRetryTimer = null;
const REGISTRATION_RETRY_BASE_MS = 250;
const REGISTRATION_RETRY_MAX = 5;
function scheduleRegistrationSync() {
  if (registrationSyncTimer) return;
  registrationSyncTimer = setTimeout(() => {
    registrationSyncTimer = null;
    void syncContentScriptRegistration();
  }, 0);
}

function getTabSiteKey(tab) {
  if (!canAccessTabUrl(tab?.url)) {
    return '';
  }

  return backgroundShared.getSiteKey(backgroundShared.extractHostname(tab.url));
}

function tabMatchesSiteKey(tabUrl, siteKey) {
  if (typeof tabUrl !== 'string' || !siteKey) return false;
  const hostname = backgroundShared.extractHostname(tabUrl);
  return backgroundShared.getSiteKey(hostname) === siteKey
    || backgroundShared.getLegacySiteKey(hostname) === siteKey;
}

function tabMatchesSiteForControl(tabKey, siteKey) {
  if (!tabKey || !siteKey) return false;
  if (backgroundShared.isSiteFamilyDefaultExcluded(tabKey) && tabKey !== siteKey) return false;
  return tabKey === siteKey || backgroundShared.hostMatchesSiteKey(tabKey, siteKey);
}

const pendingBroadcastSites = new Set();
/** @type {ReturnType<typeof setTimeout> | null} */
let broadcastFlushTimer = null;
function scheduleSiteBroadcast(siteKey) {
  if (!siteKey) return;
  pendingBroadcastSites.add(siteKey);
  if (broadcastFlushTimer) return;
  broadcastFlushTimer = setTimeout(() => {
    broadcastFlushTimer = null;
    const sites = Array.from(pendingBroadcastSites);
    pendingBroadcastSites.clear();
    for (const site of sites) {
      flushSiteBroadcast(site);
    }
  }, 0);
}
function flushSiteBroadcast(siteKey) {
  chrome.tabs.query({}, (tabs) => {
    void (async () => {
      let current;
      let globalDefault = false;
      try {
        const { record } = await readSiteRecord(siteKey);
        current = record;
        globalDefault = await readGlobalDefault();
      } catch {
        return;
      }
      const effectiveEnabled = backgroundShared.getSiteEffectiveEnabled(current, globalDefault, siteKey, await isSiteBlocked(siteKey));
      tabs.forEach(tab => {
        if (!tab.url || !tab.id) return;
        const tabKey = getTabSiteKey(tab);
        if (!tabKey) return;
        if (!tabMatchesSiteForControl(tabKey, siteKey)) return;
        chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_CHANGED',
          siteKey,
          enabled: effectiveEnabled,
          gainDb: current.gainDb,
          targetLufs: current.targetLufs,
          ceilingDb: current.ceilingDb,
          excluded: current.excluded,
        }).catch(() => {});
      });
    })();
  });
}


async function injectMainWorldScript(tabId, file, frameId) {
  const target = (typeof frameId === 'number' && Number.isFinite(frameId))
    ? { tabId, frameIds: [frameId] }
    : { tabId };
  const gate = await injectFrameGate(target, 'MAIN');
  if (!gate.ok) {
    return { ok: false, error: gate.error || 'Frame gate failed.' };
  }
  if (gate.frames.length > 0 && gate.frames.every((frame) => frame.excluded)) {
    return { ok: false, error: 'Frame is excluded; page hook not injected.' };
  }
  try {
    await chrome.scripting.executeScript({
      target,
      files: [file],
      world: 'MAIN',
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

/**
 * Inject the ISOLATED pair into exactly the frames that do not have it.
 * @param {number} tabId
 */
async function injectMissingFrames(tabId) {
  const gate = await injectFrameGate({ tabId, allFrames: true }, 'ISOLATED');
  if (!gate.ok) {
    throw new Error(gate.error || 'Frame gate failed.');
  }
  /** @type {number[]} */
  const missing = [];
  for (const frame of gate.frames) {
    if (typeof frame.frameId !== 'number') continue;
    if (frame.present !== true) missing.push(frame.frameId);
  }
  if (missing.length === 0) return;
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: missing },
    files: INJECTABLE_FILES,
  });
}

/**
 * Arm the MAIN-world page hook in every non-excluded frame of a tab.
 * Best effort: a frame can vanish between the gate and the injection, so a
 * batch failure is retried one frame at a time; one bad frame never aborts the
 * others and no failure is fatal to the caller.
 * @param {number} tabId
 * @returns {Promise<{ ok: boolean, frameIds: number[], error?: string }>}
 */
async function armAllFramesWithPageHook(tabId) {
  const gate = await injectFrameGate({ tabId, allFrames: true }, 'MAIN');
  if (!gate.ok) return { ok: false, frameIds: [], error: gate.error || 'Frame gate failed.' };
  /** @type {number[]} */
  const frameIds = [];
  for (const frame of gate.frames) {
    if (typeof frame.frameId === 'number' && frame.excluded !== true) frameIds.push(frame.frameId);
  }
  if (frameIds.length === 0) return { ok: false, frameIds, error: 'No eligible frames for the page hook.' };
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds },
      files: ['page-hook.js'],
      world: 'MAIN',
    });
    return { ok: true, frameIds };
  } catch (error) {
    /** @type {number[]} */
    const armed = [];
    for (const frameId of frameIds) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          files: ['page-hook.js'],
          world: 'MAIN',
        });
        armed.push(frameId);
      } catch (frameError) {
        console.warn('[bg] page-hook arm skipped frame', tabId, frameId, String(frameError));
      }
    }
    return armed.length > 0
      ? { ok: true, frameIds: armed }
      : { ok: false, frameIds: [], error: String((error && error.message) || error) };
  }
}

async function injectTabScripts(tabId) {
  await injectMissingFrames(tabId);
  const armed = await armAllFramesWithPageHook(tabId);
  if (!armed.ok) console.warn('[bg] all-frame page-hook arm skipped:', armed.error);
}

/**
 * Arm the CURRENT document after the first explicit enable of a site.
 * @param {unknown} tabId
 * @param {string} siteKey
 * @returns {Promise<boolean>}
 */
async function armFirstEnableInPlace(tabId, siteKey) {
  if (typeof tabId !== 'number' || !Number.isFinite(tabId) || !chrome.scripting) return false;
  if (await isSiteBlocked(siteKey)) return false;
  try {
    await injectTabScripts(tabId);
    return true;
  } catch (error) {
    console.warn('[bg] first-enable in-place arm failed:', String(error));
    return false;
  }
}

/** @returns {Promise<Record<string, any>>} */
async function readPendingSessionRecord() {
  const stored = await sessionArea().get(PENDING_SESSION_KEY);
  const record = stored && stored[PENDING_SESSION_KEY];
  if (!record || typeof record !== 'object' || !('version' in record) || record.version !== PENDING_SESSION_VERSION
    || !('states' in record) || !record.states || typeof record.states !== 'object') return {};
  return /** @type {Record<string, any>} */ (record.states);
}

async function getPendingSessionStates() {
  return readPendingSessionRecord();
}

let pendingSessionWriteChain = Promise.resolve();

async function setPendingSessionState(tabId, value) {
  if (!tabId) return;
  const key = String(tabId);
  const task = async () => {
    const states = await readPendingSessionRecord();
    if (value) states[key] = value;
    else delete states[key];
    await sessionArea().set({
      [PENDING_SESSION_KEY]: { version: PENDING_SESSION_VERSION, states },
    });
  };
  const run = pendingSessionWriteChain.then(task, task);
  pendingSessionWriteChain = run.catch(() => {});
  await run;
}

async function tryApplyPendingSessionState(tabId, tab) {
  if (!tabId) return false;

  const pending = await getPendingSessionStates();
  const entry = pending[String(tabId)];
  if (!entry) return false;

  if (!canAccessTabUrl(tab?.url)) {
    return false;
  }

  if (getTabSiteKey(tab) !== entry.siteKey) {
    return false;
  }

  if (await isSiteBlocked(entry.siteKey)) {
    return false;
  }

  if (!(await tabHostPermissionGranted(tab))) {
    return false;
  }

  try {
    await injectTabScripts(tabId);

    await chrome.tabs.sendMessage(tabId, {
      type: 'SET_DOCUMENT_STATE',
      siteKey: entry.siteKey,
      enabled: Boolean(entry.enabled),
      gainDb: entry.gainDb,
      targetLufs: entry.targetLufs,
      ceilingDb: entry.ceilingDb,
      transient: true,
    }, { frameId: 0 });
    await setPendingSessionState(tabId, null);
    return true;
  } catch (error) {
    console.warn('[bg] pending session apply failed:', tabId, String(error));
    return false;
  }
}

async function armGlobalDefaultTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (!tab.id || !canAccessTabUrl(tab.url)) continue;
    const siteKey = getTabSiteKey(tab);
    if (!siteKey || await isSiteBlocked(siteKey)) continue;
    const { record } = await readSiteRecord(siteKey);
    if (backgroundShared.isSiteFamilyDefaultExcluded(siteKey) && record.enabled !== true) continue;
    if (backgroundShared.getSiteEffectiveEnabled(record, true, siteKey) !== true) continue;
    if (!(await tabHostPermissionGranted(tab))) continue;
    await setPendingSessionState(tab.id, {
      siteKey,
      enabled: true,
      gainDb: record.gainDb,
      targetLufs: record.targetLufs,
      ceilingDb: record.ceilingDb,
      source: 'global-default',
    });
    await tryApplyPendingSessionState(tab.id, tab);
  }
}

async function clearGlobalDefaultPendingSessions() {
  const states = await getPendingSessionStates();
  let changed = false;
  for (const [key, entry] of Object.entries(states)) {
    if (entry && entry.source === 'global-default') {
      delete states[key];
      changed = true;
    }
  }
  if (!changed) return;
  await sessionArea().set({
    [PENDING_SESSION_KEY]: { version: PENDING_SESSION_VERSION, states },
  });
}

async function softRecheckDocument(tabId, siteKey) {
  if (!tabId) {
    return { ok: false, error: 'Missing tabId.' };
  }

  /** @type {chrome.tabs.Tab | null} */
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: 'Tab unavailable.' };
  }

  if (!canAccessTabUrl(tab?.url)) {
    return { ok: true, activation: { state: 'restricted', message: 'Enabled. Reload on a supported page.' } };
  }

  if (siteKey && getTabSiteKey(tab) !== siteKey) {
    return { ok: true, activation: { state: 'idle' } };
  }

  if (await isSiteBlocked(siteKey || getTabSiteKey(tab))) {
    return { ok: true, activation: { state: 'idle' } };
  }

  if (!(await tabHostPermissionGranted(tab))) {
    return { ok: true, activation: { state: 'idle' } };
  }

  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'SOFT_RECHECK_DOCUMENT' }, { frameId: 0 });
  } catch {
    return { ok: true, activation: { state: 'reload', message: RELOAD_NOTICE_MESSAGE } };
  }
}

/**
 * Inject the ISOLATED pair into open tabs of a site.
 * @param {string} siteKey
 * @param {{ includeDescendants?: boolean }} [options] descendants of the key
 */
async function syncExistingTabsForSite(siteKey, options = {}) {
  if (!siteKey) {
    return;
  }

  if (await isSiteBlocked(siteKey)) {
    return;
  }

  const includeDescendants = options.includeDescendants === true;
  const tabs = await chrome.tabs.query({});
  const matchingTabs = tabs.filter((tab) => {
    const tabSiteKey = getTabSiteKey(tab);
    if (!tab.id || !tabSiteKey) return false;
    if (tabSiteKey === siteKey) return true;
    return includeDescendants && tabMatchesSiteForControl(tabSiteKey, siteKey);
  });

  await Promise.all(matchingTabs.map(async (tab) => {
    if (!tab.id || !canAccessTabUrl(tab.url)) {
      return;
    }

    if (!(await tabHostPermissionGranted(tab))) {
      return;
    }

    try {
      await injectTabScripts(tab.id);
    } catch (error) {
      console.warn('[bg] skipped tab injection:', tab.id, String(error));
    }
  }));
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tabId || (changeInfo.status !== 'complete' && typeof changeInfo.url !== 'string')) {
    return;
  }

  void tryApplyPendingSessionState(tabId, tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void setPendingSessionState(tabId, null);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type) return false;

  console.log('[bg] received:', message.type, message.hostname);

  void (async () => {
    switch (message.type) {
      case 'TOGGLE_SITE': {
        const hostname = String(message.hostname || message.siteKey || '');
        if (!hostname) throw new Error('Missing hostname.');

        const siteKey = backgroundShared.getSiteKey(hostname);
        /** @type {{ seq: number, nextEnabled: boolean, gainDb: number, targetLufs: number, ceilingDb: number, excluded: boolean }} */
        const outcome = await withStorageWrite(async () => {
          const globalDefault = backgroundShared.normalizeGlobalDefault(
            (await readStorageSnapshot())[backgroundShared.GLOBAL_DEFAULT_KEY],
          );
          const { record: storedRec } = await readSiteRecord(siteKey);
          const nextEnabled = !backgroundShared.getSiteEffectiveEnabled(storedRec, globalDefault, siteKey, await isSiteBlocked(siteKey));
          if (nextEnabled && !storedRec.excluded && !(await isSiteBlocked(siteKey))) {
            const granted = await ensureHostPermissions(backgroundShared.hostPermissionOriginsForSite(siteKey));
            if (!granted) throw new Error('Host permission was not granted. Site stays off.');
          }
          const nextSeq = storedRec.seq + 1;
          const next = backgroundShared.normalizeSiteRecord({
            enabled: nextEnabled,
            gainDb: storedRec.gainDb,
            targetLufs: storedRec.targetLufs,
            ceilingDb: storedRec.ceilingDb,
            seq: nextSeq,
            mirror: nextEnabled,
            excluded: storedRec.excluded,
            seen: storedRec.seen || nextEnabled || globalDefault,
          }, siteKey);
          await writeSiteRecord(siteKey, next);
          return { seq: nextSeq, nextEnabled, gainDb: next.gainDb, targetLufs: next.targetLufs, ceilingDb: next.ceilingDb, excluded: next.excluded };
        });
        console.log('[bg] stored toggle:', siteKey, outcome.nextEnabled);
        return {
          ok: true,
          enabled: outcome.nextEnabled,
          gainDb: outcome.gainDb,
          targetLufs: outcome.targetLufs,
          ceilingDb: outcome.ceilingDb,
          excluded: outcome.excluded,
          siteKey,
          seq: outcome.seq,
        };
      }
      case 'SET_SITE_STATE': {
        const hostname = String(message.hostname || message.siteKey || '');
        if (!hostname) throw new Error('Missing hostname.');

        const siteKey = backgroundShared.getSiteKey(hostname);
        const persist = message.persist !== false;
        const intent = extractIntentSet(/** @type {Record<string, unknown>} */ (message));

        /** @type {{ seq: number, enabled: boolean, gainDb: number, targetLufs: number, ceilingDb: number, enabledApplied: boolean, excluded: boolean, exclusionChanged: boolean, previousExcluded: boolean, wasSeen: boolean, seen: boolean }} */
        const applied = await withStorageWrite(async () => {
          const globalDefault = backgroundShared.normalizeGlobalDefault(
            (await readStorageSnapshot())[backgroundShared.GLOBAL_DEFAULT_KEY],
          );
          const { record: storedRec } = await readSiteRecord(siteKey);
          let enabled = storedRec.enabled;
          let gainDb = storedRec.gainDb;
          let targetLufs = storedRec.targetLufs;
          let ceilingDb = storedRec.ceilingDb;
          let excluded = storedRec.excluded;
          let enabledApplied = false;
          if (Object.prototype.hasOwnProperty.call(intent, 'enabled')) {
            enabled = Boolean(intent.enabled);
            enabledApplied = true;
          }
          if (Object.prototype.hasOwnProperty.call(intent, 'gainDb')) gainDb = backgroundShared.clampGainDb(intent.gainDb);
          if (Object.prototype.hasOwnProperty.call(intent, 'targetLufs')) targetLufs = backgroundShared.clampTargetLufs(intent.targetLufs, storedRec.targetLufs);
          if (Object.prototype.hasOwnProperty.call(intent, 'ceilingDb')) ceilingDb = backgroundShared.clampCeilingDb(intent.ceilingDb, storedRec.ceilingDb);
          const exclusionChanged = Object.prototype.hasOwnProperty.call(intent, 'excluded')
            && Boolean(intent.excluded) !== storedRec.excluded;
          if (Object.prototype.hasOwnProperty.call(intent, 'excluded')) {
            excluded = Boolean(intent.excluded);
          }
          if (enabled && !excluded
            && Object.prototype.hasOwnProperty.call(intent, 'enabled')
            && !(await isSiteBlocked(siteKey))) {
            const granted = await ensureHostPermissions(backgroundShared.hostPermissionOriginsForSite(siteKey));
            if (!granted) {
              if (persist) throw new Error('Host permission was not granted. Site stays off.');
              enabled = false;
            }
          }
          const requestedEnabledChange = Object.prototype.hasOwnProperty.call(intent, 'enabled');
          const nextSeq = storedRec.seq + 1;
          const next = backgroundShared.normalizeSiteRecord({
            enabled,
            gainDb,
            targetLufs,
            ceilingDb,
            seq: nextSeq,
            mirror: requestedEnabledChange ? enabled : storedRec.mirror,
            excluded,
            seen: storedRec.seen || enabled || (globalDefault && enabledApplied),
          }, siteKey);

          if (persist) {
            await writeSiteRecord(siteKey, next);
            await setPendingSessionState(message.tabId, null);
          }
          return {
            seq: persist ? nextSeq : storedRec.seq,
            enabled: next.enabled,
            gainDb: next.gainDb,
            targetLufs: next.targetLufs,
            ceilingDb: next.ceilingDb,
            enabledApplied,
            excluded: next.excluded,
            exclusionChanged,
            previousExcluded: storedRec.excluded,
            wasSeen: storedRec.seen,
            seen: next.seen,
          };
        });

        if (!persist && message.tabId) {
          await setPendingSessionState(
            message.tabId,
            {
              siteKey,
              enabled: applied.enabled,
              gainDb: applied.gainDb,
              targetLufs: applied.targetLufs,
              ceilingDb: applied.ceilingDb,
            },
          );
        }
        if (persist && applied.exclusionChanged && applied.excluded) {
          await teardownHooksForSite(siteKey, { includeDescendants: true, mode: 'destroy' });
        }
        if (persist && applied.enabledApplied && !applied.enabled) {
          await teardownHooksForSite(siteKey, { mode: 'stop' });
        }
        console.log('[bg]', persist ? 'stored:' : 'transient:', siteKey, JSON.stringify(applied));
        const firstEnable = persist
          && applied.enabledApplied
          && applied.enabled
          && !applied.excluded
          && !applied.wasSeen;
        let activation = applied.excluded
          ? { state: 'idle' }
          : (!applied.enabled
            ? { state: 'stop' }
            : (applied.wasSeen
              ? { state: 'live' }
              : { state: 'reload', message: RELOAD_NOTICE_MESSAGE }));
        if (firstEnable && await armFirstEnableInPlace(message.tabId, siteKey)) {
          activation = { state: 'live' };
        }
        return {
          ok: true,
          enabled: applied.enabled,
          gainDb: applied.gainDb,
          targetLufs: applied.targetLufs,
          ceilingDb: applied.ceilingDb,
          excluded: applied.excluded,
          siteKey,
          seq: applied.seq,
          seen: applied.seen,
          activation,
        };
      }
      case 'GET_SITE_STATE': {
        const hostname = String(message.hostname || message.siteKey || '');
        if (!hostname) return { ok: true, enabled: false, gainDb: 0, targetLufs: backgroundShared.DEFAULT_TARGET_LUFS, ceilingDb: backgroundShared.DEFAULT_CEILING_DB };
        const siteKey = backgroundShared.getSiteKey(hostname);

        const reconciled = await withStorageWrite(async () => {
          const { record, fromLegacy } = await readSiteRecord(siteKey);
          if (fromLegacy) {
            await writeSiteRecord(siteKey, record);
          }
          return record;
        });
        const globalDefault = backgroundShared.normalizeGlobalDefault(
          (await readStorageSnapshot())[backgroundShared.GLOBAL_DEFAULT_KEY],
        );
        const ancestorBlocked = await isSiteBlocked(siteKey);
        return {
          ok: true,
          enabled: backgroundShared.getSiteEffectiveEnabled(reconciled, globalDefault, siteKey, ancestorBlocked),
          gainDb: reconciled.gainDb,
          targetLufs: reconciled.targetLufs,
          ceilingDb: reconciled.ceilingDb,
          excluded: ancestorBlocked ? true : reconciled.excluded,
          siteKey,
          seq: reconciled.seq,
        };
      }
      case 'CONTROL_HOOK': {
        const tabId = _sender?.tab?.id;
        if (!tabId) throw new Error('No tab for hook control.');
        const frameId = (typeof _sender?.frameId === 'number' && Number.isFinite(_sender.frameId))
          ? _sender.frameId
          : 0;
        const senderUrl = String(_sender?.url || _sender?.tab?.url || '');
        const siteKey = backgroundShared.getSiteKey(backgroundShared.extractHostname(senderUrl));
        const action = String(message.action || 'status');
        if (backgroundShared.isSiteFamilyDefaultExcluded(siteKey)) {
          const { record: ownRecord } = await readSiteRecord(siteKey);
          if (ownRecord.enabled !== true) {
            await controlHookFrame(tabId, frameId, 'destroy', {});
            return { ok: false, alive: false, active: false, error: 'Site is excluded.' };
          }
        }
        if (await isSiteBlocked(siteKey)) {
          await controlHookFrame(tabId, frameId, 'destroy', {});
          return { ok: false, alive: false, active: false, error: 'Site is excluded.' };
        }
        if (action === 'start' && !(await tabHostPermissionGranted({ url: senderUrl }))) {
          return { ok: false, alive: false, active: false, error: 'Host permission not granted.' };
        }
        const payload = message.payload && typeof message.payload === 'object'
          ? /** @type {Record<string, unknown>} */ (message.payload)
          : {};
        if (action === 'start' && payload.workletUrl === undefined) {
          payload.workletUrl = chrome.runtime.getURL('audio/normalizer-worklet.js');
        }
        return await controlHookFrame(tabId, frameId, action, payload);
      }
      case 'INJECT_PAGE_HOOK': {
        const tabId = _sender?.tab?.id;
        if (!tabId) throw new Error('No tab ID for page hook injection.');
        const senderUrl = String(_sender?.url || _sender?.tab?.url || '');
        const hookSiteKey = backgroundShared.getSiteKey(backgroundShared.extractHostname(senderUrl));
        if (await isSiteBlocked(hookSiteKey)) {
          return { ok: false, error: 'Site is excluded; page hook not injected.' };
        }
        if (!(await tabHostPermissionGranted({ url: senderUrl }))) {
          return { ok: false, error: 'Host permission not granted; page hook not injected.' };
        }
        const senderFrameId = (typeof _sender?.frameId === 'number' && Number.isFinite(_sender.frameId))
          ? _sender.frameId
          : 0;
        const injected = await injectMainWorldScript(tabId, 'page-hook.js', senderFrameId);
        if (!injected?.ok) return { ok: false, error: injected?.error || 'Page hook injection failed.' };
        return { ok: true };
      }
      case 'SOFT_RECHECK_DOCUMENT': {
        return softRecheckDocument(message.tabId, String(message.siteKey || ''));
      }
      default:
        return { ok: false, error: `Unknown: ${message.type}` };
    }
  })()
    .then((r) => sendResponse(r))
    .catch((e) => {
      console.error('[bg] error:', e);
      sendResponse({ ok: false, error: String(e) });
    });

  return true;
});

chrome.runtime.onStartup.addListener(async () => {
  await syncContentScriptRegistration();
  if (await readGlobalDefault()) await armGlobalDefaultTabs();
  try {
    await migrateActiveSitesOnce();
  } catch (e) {
    console.warn('[bg] startup migration failed, continuing to re-inject:', String(e));
  }
  try {
    /** @type {Record<string, unknown>} */
    let all = {};
    try {
      all = await chrome.storage.local.get(null);
    } catch {
      all = await chrome.storage.local.get({ activeSites: {}, siteSettings: {}, siteToggles: {} });
    }
    const enabledKeys = new Set();
    for (const [key, value] of Object.entries(all || {})) {
      if (backgroundShared.isSiteStorageKey(key) && value && typeof value === 'object') {
        const rec = backgroundShared.normalizeSiteRecord(value, backgroundShared.siteKeyFromStorageKey(key));
        if (rec.enabled) enabledKeys.add(backgroundShared.siteKeyFromStorageKey(key));
      }
    }
    {
      const siteSettings = /** @type {Record<string, unknown>} */ (all.siteSettings || {});
      const activeSites = /** @type {Record<string, unknown>} */ (all.activeSites || {});
      const siteToggles = /** @type {Record<string, unknown>} */ (all.siteToggles || {});
      /** @type {Set<string>} */
      const candidates = new Set();
      for (const raw of Object.keys(siteSettings)) {
        const k = backgroundShared.getSiteKey(raw);
        if (k) candidates.add(k);
      }
      for (const [raw, v] of Object.entries(activeSites)) {
        if (!v) continue;
        const k = backgroundShared.getSiteKey(raw);
        if (k) candidates.add(k);
      }
      for (const [raw, v] of Object.entries(siteToggles)) {
        if (typeof v !== 'boolean') continue;
        const k = backgroundShared.getSiteKey(raw);
        if (k) candidates.add(k);
      }
      for (const candidate of candidates) {
        if (enabledKeys.has(candidate)) continue;
        const perKey = backgroundShared.siteStorageKey(candidate);
        if (perKey && all[perKey] && typeof all[perKey] === 'object') continue;
        const rec = backgroundShared.migrateLegacyToRecord(siteSettings, activeSites, siteToggles, candidate);
        if (rec && rec.enabled) enabledKeys.add(candidate);
      }
    }
    for (const key of enabledKeys) {
      try {
        await syncExistingTabsForSite(key);
      } catch (e) {
        console.warn('[bg] startup re-injection failed for', key, ':', String(e));
      }
    }
  } catch (e) {
    console.warn('[bg] startup re-injection failed:', String(e));
  }
});

async function reinjectHooksForEnabledSites() {
  /** @type {Record<string, unknown>} */
  let all;
  try {
    all = await readStorageSnapshot();
  } catch {
    return;
  }
  const enabledKeys = [];
  for (const [siteKey, record] of collectPerSiteRecords(all)) {
    if (record.enabled && !record.excluded) enabledKeys.push(siteKey);
  }
  if (enabledKeys.length === 0) return;

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (!tab.id || !canAccessTabUrl(tab.url)) continue;
    const tabKey = getTabSiteKey(tab);
    if (!enabledKeys.some((key) => tabMatchesSiteForControl(tabKey, key))) continue;
    if (!(await tabHostPermissionGranted(tab))) continue;
    try {
      await teardownTabHook(tab.id, 'destroy');
      await armAllFramesWithPageHook(tab.id);
    } catch (error) {
      console.warn('[bg] update re-injection failed for tab', tab.id, ':', String(error));
    }
  }
}

async function requestPermissionsForEnabledSitesOnUpdate() {
  try {
    const all = /** @type {Record<string, unknown>} */ (await readStorageSnapshot());
    const globalDefault = backgroundShared.normalizeGlobalDefault(all[backgroundShared.GLOBAL_DEFAULT_KEY]);
    /** @type {Set<string>} */
    const origins = new Set();
    if (globalDefault) {
      for (const origin of backgroundShared.GLOBAL_HOST_PERMISSION_ORIGINS) origins.add(origin);
    }
    const records = collectPerSiteRecords(all);
    for (const [siteKey, record] of records) {
      if (!record.enabled || record.excluded) continue;
      for (const origin of backgroundShared.hostPermissionOriginsForSite(siteKey)) origins.add(origin);
    }
    for (const siteKey of collectLegacyEnabledSiteKeys(all, records)) {
      for (const origin of backgroundShared.hostPermissionOriginsForSite(siteKey)) origins.add(origin);
    }
    if (origins.size === 0) return;
    await requestHostPermissions(Array.from(origins));
  } catch (e) {
    console.warn('[bg] update host-permission migration failed, continuing:', String(e));
  }
}

chrome.runtime.onInstalled?.addListener?.((details) => {
  void (async () => {
    if (details?.reason === 'update') await requestPermissionsForEnabledSitesOnUpdate();
    await syncContentScriptRegistration();
    if (await readGlobalDefault()) await armGlobalDefaultTabs();
    if (details?.reason !== 'update') return;
    await reinjectHooksForEnabledSites();
  })();
});

chrome.permissions?.onRemoved?.addListener?.(() => {
  scheduleRegistrationSync();
});

chrome.permissions?.onAdded?.addListener?.(() => {
  scheduleRegistrationSync();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  invalidateStorageSnapshot();
  if (Object.prototype.hasOwnProperty.call(changes, backgroundShared.GLOBAL_DEFAULT_KEY)) {
    const enabled = backgroundShared.normalizeGlobalDefault(
      changes[backgroundShared.GLOBAL_DEFAULT_KEY].newValue,
    );
    scheduleRegistrationSync();
    if (enabled) {
      void (async () => {
        await requestHostPermissions(backgroundShared.GLOBAL_HOST_PERMISSION_ORIGINS);
        await syncContentScriptRegistration();
        await armGlobalDefaultTabs();
      })();
    } else void clearGlobalDefaultPendingSessions();
  }
  if (changes.siteToggles) {
    const newToggles = changes.siteToggles.newValue || {};
    const oldToggles = changes.siteToggles.oldValue || {};
    for (const siteKey of Object.keys(newToggles)) {
      if (newToggles[siteKey] !== oldToggles[siteKey]) {
        chrome.tabs.query({}, (tabs) => {
          void (async () => {
            const { record } = await readSiteRecord(backgroundShared.getSiteKey(siteKey) || siteKey);
            if (record.enabled !== Boolean(newToggles[siteKey])) return;
            tabs.forEach(tab => {
              if (tab.url && tab.id && tabMatchesSiteKey(tab.url, siteKey) && tabMatchesSiteForControl(getTabSiteKey(tab), backgroundShared.getSiteKey(siteKey))) {
                chrome.tabs.sendMessage(tab.id, {
                  type: 'TOGGLE_CHANGED',
                  siteKey,
                  enabled: newToggles[siteKey],
                  gainDb: record.gainDb,
                  targetLufs: record.targetLufs,
                  ceilingDb: record.ceilingDb,
                  excluded: record.excluded,
                }, { frameId: 0 }).catch(() => {});
              }
            });
          })();
        });
      }
    }
  }
  for (const [key, change] of Object.entries(changes)) {
    if (!backgroundShared.isSiteStorageKey(key)) continue;
    const siteKey = backgroundShared.siteKeyFromStorageKey(key);
    if (!siteKey) continue;
    const oldRec = change.oldValue && typeof change.oldValue === 'object'
      ? backgroundShared.normalizeSiteRecord(change.oldValue, siteKey)
      : null;
    const newRec = change.newValue && typeof change.newValue === 'object'
      ? backgroundShared.normalizeSiteRecord(change.newValue, siteKey)
      : null;
    if (!newRec) {
      scheduleRegistrationSync();
      continue;
    }
    if (!oldRec
      || oldRec.enabled !== newRec.enabled
      || oldRec.excluded !== newRec.excluded
      || oldRec.seen !== newRec.seen) {
      scheduleRegistrationSync();
    }
    if (newRec.excluded && (!oldRec || oldRec.excluded !== true)) {
      void teardownHooksForSite(backgroundShared.siteKeyFromStorageKey(key), {
        includeDescendants: true,
        mode: 'destroy',
      });
    }
    if (oldRec && oldRec.enabled === newRec.enabled
      && oldRec.gainDb === newRec.gainDb
      && oldRec.targetLufs === newRec.targetLufs
      && oldRec.ceilingDb === newRec.ceilingDb
      && oldRec.excluded === newRec.excluded) continue;
    scheduleSiteBroadcast(siteKey);
  }
});
void syncContentScriptRegistration();
