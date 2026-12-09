importScripts('shared.js', 'player-actions.js');

const {
  extractHostname,
  isSupportedUrl,
  normalizeSettings,
} = self.SlowedReverbShared;

const {
  SAVED_LIMIT,
  capSaved,
  mergeSavedLists,
  sanitizeSaved,
  sanitizeTime,
  sanitizeEntry,
  upsertSaved,
} = self.SlowedReverbPlayerActions;

const SITE_SETTINGS_KEY = 'siteSettings';
const SITE_TOGGLES_KEY = 'siteToggles';
const TAB_SESSION_KEY = 'tabSessionById';
const TAB_SESSION_DELETED_KEY = 'tabSessionDeletedIds';
const PLAYER_ACTIONS_KEY = 'playerActions';
const DEV_IMPORT_PATH = '.dev/section-import.json';
const DEV_IMPORT_KEY = 'devSectionImport';
const DEV_IMPORT_SUMMARY_KEY = 'devSectionImportSummary';

const tabBypassById = new Map();
const tabSessionById = new Map();
const tabSessionDeletedIds = new Set();
const TAB_SESSION_DELETED_CAP = 100;

/**
 * One ordered queue per tab. Every read and write of a tab's state runs here,
 * one operation at a time and in submission order, so a read that resumes late
 * can never land after a newer write. Shared containers keep their own chain.
 */
const tabOpQueues = new Map();

function tabQueueKey(tabId) {
  return tabId == null ? '' : String(tabId);
}

function runTabOp(tabId, task) {
  const key = tabQueueKey(tabId);
  const previous = tabOpQueues.get(key) || Promise.resolve();
  const run = previous.then(task);
  const tail = run.then(() => {}, () => {});
  tabOpQueues.set(key, tail);
  tail.then(() => {
    if (tabOpQueues.get(key) === tail) tabOpQueues.delete(key);
  });
  return run;
}

/** The tab state version: bumped by every mutation that runs inside the queue. */
const tabStateVersionById = new Map();

function getTabStateVersion(tabId) {
  return tabStateVersionById.get(tabQueueKey(tabId)) || 0;
}

function bumpTabStateVersion(tabId) {
  const key = tabQueueKey(tabId);
  tabStateVersionById.set(key, (tabStateVersionById.get(key) || 0) + 1);
}

const siteStateVersionBySite = new Map();

function getSiteStateVersion(siteKey) {
  return siteKey ? (siteStateVersionBySite.get(siteKey) || 0) : 0;
}

function bumpSiteStateVersion(siteKey) {
  if (!siteKey) return;
  siteStateVersionBySite.set(siteKey, getSiteStateVersion(siteKey) + 1);
}

const TAB_BUILD_SEQUENCE_KEY = 'tabBuildSequenceFloor';
let buildSequenceFloor = 0;
let buildSequenceCounter = 0;

function noteBuildSequenceFloor(stored) {
  const value = Number(stored && stored[TAB_BUILD_SEQUENCE_KEY]);
  if (Number.isFinite(value)) buildSequenceFloor = Math.max(buildSequenceFloor, value);
  buildSequenceFloor = Math.max(buildSequenceFloor, Date.now() * 1000);
}

async function nextTabStateBuildSequence() {
  buildSequenceCounter += 1;
  buildSequenceFloor = Math.max(buildSequenceFloor + 1, Date.now() * 1000 + buildSequenceCounter);
  try {
    await chrome.storage.session.set({ [TAB_BUILD_SEQUENCE_KEY]: buildSequenceFloor });
  } catch {
  }
  return buildSequenceFloor;
}

let tabSessionPersistChain = Promise.resolve();

function isTabSessionDeleted(tabId) {
  return tabSessionDeletedIds.has(tabId) || tabSessionDeletedIds.has(String(tabId));
}

function rememberDeletedTabIds(ids) {
  if (!Array.isArray(ids)) return;
  for (const id of ids) {
    if (id == null || tabSessionById.has(id)) continue;
    tabSessionDeletedIds.add(id);
  }
}

let playerSectionSaveChain = Promise.resolve();
let settingsWriteChain = Promise.resolve();

function queuePlayerSectionSave(entry) {
  const normalized = sanitizeEntry(entry, true);
  if (normalized === null) return Promise.reject(new Error('Invalid section entry.'));
  playerSectionSaveChain = playerSectionSaveChain
    .catch(() => [])
    .then(async () => {
      const stored = await chrome.storage.local.get(PLAYER_ACTIONS_KEY);
      const raw = stored ? stored[PLAYER_ACTIONS_KEY] : null;
      const current = sanitizeSaved(raw ? raw.sections : undefined);
      const next = capSaved(upsertSaved(current, normalized), SAVED_LIMIT);
      const write = {};
      write[PLAYER_ACTIONS_KEY] = { sections: next };
      await chrome.storage.local.set(write);
      return next;
    });
  return playerSectionSaveChain;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The stored schema, minus a forget: both bounds null is a live save action. */
function isValidSectionEntry(entry) {
  if (!isPlainObject(entry)) return false;
  if (typeof entry.videoId !== 'string' || entry.videoId === '') return false;
  const startSeconds = sanitizeTime(entry.startSeconds);
  const endSeconds = sanitizeTime(entry.endSeconds);
  if (startSeconds === undefined || endSeconds === undefined) return false;
  return startSeconds !== null || endSeconds !== null;
}

function validateSectionImport(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return { error: 'invalid_entries' };
  const seen = new Set();
  const batch = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isValidSectionEntry(entry)) return { error: 'invalid_entry', index };
    if (seen.has(entry.videoId)) return { error: 'duplicate_entry', index };
    seen.add(entry.videoId);
    batch.push(sanitizeEntry(entry, true));
  }
  return { batch };
}

/**
 * The destination is merged into and written back, so it has to be clean
 * already: a malformed or duplicated stored entry is refused instead of being
 * sanitized out of the saved list. The list comes back as stored, so fields
 * this path does not know about survive the round trip.
 */
function readStoredSections(raw) {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    return { error: 'invalid_destination' };
  }
  const sections = raw ? raw.sections : undefined;
  if (sections === undefined || sections === null) return { list: [] };
  if (!Array.isArray(sections)) return { error: 'invalid_destination' };
  const seen = new Set();
  for (let index = 0; index < sections.length; index += 1) {
    const entry = sections[index];
    if (!isValidSectionEntry(entry)) return { error: 'invalid_destination', index };
    if (seen.has(entry.videoId)) return { error: 'invalid_destination', index };
    seen.add(entry.videoId);
  }
  return { list: sections };
}

/**
 * Merges saved sections from one local array. All-or-nothing: a single invalid
 * entry, a duplicate id, a malformed saved list, or a merge past the shared
 * SAVED_LIMIT returns an error and leaves storage untouched. A
 * videoId already saved keeps its destination entry and counts as skipped, new
 * ids append in source order, and the write carries every other playerActions
 * field through unchanged.
 *
 * The work rides the same `playerSectionSaveChain` as SAVE_PLAYER_SECTION, so an
 * import and a tab's save can never read-modify-write over each other.
 */
async function importPlayerSections(entries) {
  const validated = validateSectionImport(entries);
  if (validated.error) {
    const rejected = { ok: false, error: validated.error };
    if (validated.index !== undefined) rejected.index = validated.index;
    return rejected;
  }

  playerSectionSaveChain = playerSectionSaveChain
    .catch(() => [])
    .then(async () => {
      try {
        const stored = await chrome.storage.local.get(PLAYER_ACTIONS_KEY);
        const raw = stored ? stored[PLAYER_ACTIONS_KEY] : undefined;
        const existing = readStoredSections(raw);
        if (existing.error) {
          const refused = { ok: false, error: existing.error };
          if (existing.index !== undefined) refused.index = existing.index;
          return refused;
        }
        const merged = mergeSavedLists(existing.list, validated.batch, SAVED_LIMIT);
        if (merged.ok !== true) return merged;
        if (merged.imported > 0) {
          const next = isPlainObject(raw) ? { ...raw, sections: merged.sections } : { sections: merged.sections };
          const write = {};
          write[PLAYER_ACTIONS_KEY] = next;
          await chrome.storage.local.set(write);
        }
        return { ok: true, imported: merged.imported, skipped: merged.skipped, sections: merged.sections };
      } catch (error) {
        return {
          ok: false,
          error: 'storage_failed',
          detail: String(error && error.message ? error.message : error),
        };
      }
    });
  return playerSectionSaveChain;
}


async function sha256Hex(text) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) throw new Error('No SHA-256.');
  const bytes = new TextEncoder().encode(text);
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A digest of the saved bounds only: the summary never carries song ids. */
async function canonicalSectionsDigest(sections) {
  const canonical = sections
    .map((entry) => [entry.videoId, entry.startSeconds, entry.endSeconds])
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return sha256Hex(JSON.stringify(canonical));
}

async function readDevImportText() {
  if (typeof fetch !== 'function') return null;
  try {
    const response = await fetch(chrome.runtime.getURL(DEV_IMPORT_PATH));
    if (!response || response.ok !== true) return null;
    return await response.text();
  } catch {
    return null;
  }
}

/**
 * Records the outcome where the lead can read it without extension devtools:
 * a hidden attribute on an open YouTube Music document, and the same object in
 * storage for a run that had no eligible tab. Both carry counts and a digest,
 * never ids.
 */
async function reportDevImport(summary) {
  try {
    await chrome.storage.local.set({ [DEV_IMPORT_SUMMARY_KEY]: summary });
  } catch {
  }
  try {
    const tabs = await chrome.tabs.query({ url: 'https://music.youtube.com/*' });
    for (const tab of tabs) {
      if (tab.id == null) continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (value) => {
            document.documentElement.dataset.slraImportSummary = value;
          },
          args: [JSON.stringify(summary)],
        });
        return true;
      } catch {
      }
    }
  } catch {
  }
  return false;
}

async function executeDevImport() {
  const text = await readDevImportText();
  if (text === null) return null;

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const summary = { ok: false, error: 'invalid_file' };
    await reportDevImport(summary);
    return summary;
  }
  const entries = parsed && Array.isArray(parsed.sections) ? parsed.sections : null;
  if (entries === null) {
    const summary = { ok: false, error: 'invalid_file' };
    await reportDevImport(summary);
    return summary;
  }

  let hash;
  try {
    hash = await sha256Hex(text);
  } catch {
    const summary = { ok: false, error: 'hash_failed' };
    await reportDevImport(summary);
    return summary;
  }

  try {
    const marker = await chrome.storage.local.get(DEV_IMPORT_KEY);
    const seen = marker ? marker[DEV_IMPORT_KEY] : null;
    if (seen && seen.hash === hash) return null;
  } catch {
  }

  const result = await importPlayerSections(entries);
  const summary = { ok: result.ok === true };
  if (result.ok) {
    summary.imported = result.imported;
    summary.skipped = result.skipped;
    summary.before = result.sections.length - result.imported;
    summary.total = result.sections.length;
    try {
      summary.digest = await canonicalSectionsDigest(result.sections);
    } catch {
    }
  } else {
    summary.error = result.error;
    if (result.index !== undefined) summary.index = result.index;
    if (result.count !== undefined) summary.count = result.count;
    if (result.limit !== undefined) summary.limit = result.limit;
  }
  summary.at = Date.now();

  if (summary.ok) {
    try {
      await chrome.storage.local.set({
        [DEV_IMPORT_KEY]: {
          hash: hash,
          at: summary.at,
          imported: summary.imported,
          skipped: summary.skipped,
          total: summary.total,
        },
      });
    } catch {
    }
  }
  await reportDevImport(summary);
  return summary;
}

let devImportRun = null;

/** One run per service-worker lifetime; repeated startup events share it. */
function runDevSectionImport() {
  if (devImportRun === null) devImportRun = executeDevImport().catch(() => null);
  return devImportRun;
}

function getEligibleTab(tabId) {
  if (tabId == null) return null;
  return chrome.tabs.get(tabId).catch(() => null);
}

function isEligibleTab(tab) {
  return Boolean(tab?.id) && isSupportedUrl(tab.url);
}

async function injectMainWorldScript(tabId, file) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [file],
    world: 'MAIN',
  });
}

async function injectMainWorldHook(tabId) {
  const tab = await getEligibleTab(tabId);
  if (!isEligibleTab(tab)) return { ok: false, error: 'unsupported' };

  try {
    await injectMainWorldScript(tabId, 'page-hook.js');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

async function getTabBypassInQueue(tabId, siteKey) {
  if (siteKey) {
    try {
      const stored = await chrome.storage.local.get({ [SITE_TOGGLES_KEY]: {} });
      const toggles = stored[SITE_TOGGLES_KEY] || {};
      if (siteKey in toggles) return toggles[siteKey] === false;
    } catch {
    }
  }
  return tabBypassById.get(tabId) === siteKey;
}

async function setTabBypassInQueue(tabId, bypass) {
  let tab = null;
  try {
    tab = await getEligibleTab(tabId);
  } catch {
  }
  if (!isEligibleTab(tab)) return { error: 'unsupported' };
  const siteKey = extractHostname(tab.url);
  await serializeSettingsWrite(async () => {
    const toggles = await readWritableContainer(SITE_TOGGLES_KEY);
    const enabled = !bypass;
    await chrome.storage.local.set({ [SITE_TOGGLES_KEY]: { ...toggles, [siteKey]: enabled } });
  });
  if (bypass) {
    tabBypassById.set(tabId, siteKey);
  } else {
    tabBypassById.delete(tabId);
  }
  bumpTabStateVersion(tabId);
  bumpSiteStateVersion(siteKey);
  return {};
}

function clearTabBypassInQueue(tabId) {
  if (!tabBypassById.has(tabId)) return;
  tabBypassById.delete(tabId);
  bumpTabStateVersion(tabId);
}

async function getStoredSiteSettings() {
  try {
    const stored = await chrome.storage.local.get({ [SITE_SETTINGS_KEY]: {} });
    return stored[SITE_SETTINGS_KEY] || {};
  } catch {
    return {};
  }
}

/**
 * One queue for the persistent settings containers. Each task reads the
 * freshest container, so a delayed read cannot overwrite a later accepted
 * write or drop another host's key. A failed write settles the queue without
 * rejecting the next one.
 */
function serializeSettingsWrite(task) {
  const result = settingsWriteChain.then(task);
  settingsWriteChain = result.catch(() => {});
  return result;
}

/** Refuse a corrupt container instead of silently losing the write. */
async function readWritableContainer(key) {
  const stored = await chrome.storage.local.get({ [key]: {} });
  const raw = stored ? stored[key] : undefined;
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new Error('Corrupt stored ' + key + '.');
  }
  return raw || {};
}

async function setStoredSiteSettings(siteKey, patch) {
  return serializeSettingsWrite(async () => {
    const all = await readWritableContainer(SITE_SETTINGS_KEY);
    const current = all[siteKey];
    const settings = normalizeSettings({ ...(current || {}), ...patch });
    await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: { ...all, [siteKey]: settings } });
    bumpSiteStateVersion(siteKey);
    return settings;
  });
}

async function readPersistedTabSessions() {
  try {
    if (typeof chrome.storage?.session?.get !== 'function') return {};
    const stored = await chrome.storage.session.get({ [TAB_SESSION_KEY]: {}, [TAB_SESSION_DELETED_KEY]: [], [TAB_BUILD_SEQUENCE_KEY]: 0 });
    noteBuildSequenceFloor(stored);
    rememberDeletedTabIds(stored ? stored[TAB_SESSION_DELETED_KEY] : null);
    const raw = stored ? stored[TAB_SESSION_KEY] : null;
    return isPlainObject(raw) ? raw : {};
  } catch {
    return {};
  }
}

async function pruneTabSessionDeletedIds(deletedByKey) {
  let retained = [...deletedByKey.values()];
  let liveIds = null;
  try {
    if (chrome.tabs && typeof chrome.tabs.query === 'function') {
      const tabs = await chrome.tabs.query({});
      if (Array.isArray(tabs)) {
        liveIds = new Set();
        for (const tab of tabs) {
          if (tab && tab.id != null) {
            liveIds.add(tab.id);
            liveIds.add(String(tab.id));
          }
        }
      }
    }
  } catch {
    liveIds = null;
  }
  if (liveIds) {
    retained = retained.filter((tabId) => liveIds.has(tabId) || liveIds.has(String(tabId)));
  }
  if (retained.length > TAB_SESSION_DELETED_CAP) {
    retained = retained.slice(-TAB_SESSION_DELETED_CAP);
  }
  return retained;
}

async function pruneStaleTabSessionTombstones() {
  await readPersistedTabSessions();
  await queuePersistTabSessions();
}

async function persistTabSessions() {
  try {
    if (typeof chrome.storage?.session?.get !== 'function' || typeof chrome.storage?.session?.set !== 'function') return;
    const stored = await chrome.storage.session.get({ [TAB_SESSION_KEY]: {}, [TAB_SESSION_DELETED_KEY]: [], [TAB_BUILD_SEQUENCE_KEY]: 0 });
    noteBuildSequenceFloor(stored);
    rememberDeletedTabIds(stored ? stored[TAB_SESSION_DELETED_KEY] : null);
    const raw = stored ? stored[TAB_SESSION_KEY] : null;
    const deletedByKey = new Map();
    for (const tabId of tabSessionDeletedIds) {
      if (!deletedByKey.has(String(tabId))) deletedByKey.set(String(tabId), tabId);
    }
    const retainedDeletedIds = await pruneTabSessionDeletedIds(deletedByKey);
    const merged = { ...(isPlainObject(raw) ? raw : {}) };
    for (const [tabId, settings] of tabSessionById) {
      merged[String(tabId)] = settings;
    }
    for (const tabId of tabSessionDeletedIds) delete merged[String(tabId)];
    for (const tabId of retainedDeletedIds) delete merged[String(tabId)];
    await chrome.storage.session.set({
      [TAB_SESSION_KEY]: merged,
      [TAB_SESSION_DELETED_KEY]: retainedDeletedIds,
      [TAB_BUILD_SEQUENCE_KEY]: buildSequenceFloor,
    });
  } catch {
  }
}

function queuePersistTabSessions() {
  const run = tabSessionPersistChain.catch(() => {}).then(() => persistTabSessions());
  tabSessionPersistChain = run.catch(() => {});
  return run;
}

async function getTabSessionInQueue(tabId) {
  if (tabId == null) return null;
  if (tabSessionById.has(tabId)) return tabSessionById.get(tabId);
  const persisted = await readPersistedTabSessions();
  if (isTabSessionDeleted(tabId)) return null;
  const hit = persisted[String(tabId)];
  if (!hit) return null;
  const settings = normalizeSettings(hit);
  tabSessionById.set(tabId, settings);
  return settings;
}

async function setTabSessionInQueue(tabId, settings) {
  if (tabId == null || Number.isNaN(Number(tabId))) return;
  tabSessionDeletedIds.delete(tabId);
  tabSessionDeletedIds.delete(String(tabId));
  tabSessionById.set(tabId, normalizeSettings(settings));
  bumpTabStateVersion(tabId);
  await queuePersistTabSessions();
}

function capDeletedTabIds() {
  while (tabSessionDeletedIds.size > TAB_SESSION_DELETED_CAP) {
    tabSessionDeletedIds.delete(tabSessionDeletedIds.values().next().value);
  }
}

async function clearTabSessionInQueue(tabId) {
  tabSessionById.delete(tabId);
  tabSessionDeletedIds.add(tabId);
  capDeletedTabIds();
  bumpTabStateVersion(tabId);
  await queuePersistTabSessions();
}

async function resolveSettingsInQueue(tabId, scope) {
  const { eligible, siteKey } = scope;
  const session = await getTabSessionInQueue(tabId);
  if (session && !siteKey) return normalizeSettings(session);
  if (eligible && siteKey) {
    const all = await getStoredSiteSettings();
    const stored = all[siteKey];
    if (stored) return normalizeSettings(stored);
  }
  if (session) return normalizeSettings(session);
  return normalizeSettings(null);
}

const TAB_POPUP_BUILD_ATTEMPTS = 2;
const TAB_RUNTIME_BUILD_ATTEMPTS = 3;
const TAB_PUSH_BUILD_ATTEMPTS = 3;

const pendingTabPushByKey = new Map();
const correctionEntryByKey = new Map();

/**
 * Reads one consistent tab payload inside the tab queue. Each attempt stamps
 * the tab version and the one site version, reads, then re-validates the
 * stamp and the current site at emit time. A mismatch discards the payload:
 * the bounded loop rebuilds, and an exhausted call returns matched:false so
 * the caller queues exactly one follow-up instead of sending stale.
 */
async function buildTabStateInQueue(tabId, maxAttempts = TAB_PUSH_BUILD_ATTEMPTS) {
  let lastPayload = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const tab = await getEligibleTab(tabId);
    const eligible = isEligibleTab(tab);
    const siteKey = tab ? extractHostname(tab.url) : '';
    const stampVersion = getTabStateVersion(tabId);
    const stampSiteVersion = getSiteStateVersion(siteKey);
    const bypass = eligible ? await getTabBypassInQueue(tabId, siteKey) : false;
    const settings = await resolveSettingsInQueue(tabId, { eligible, siteKey });
    const buildSequence = await nextTabStateBuildSequence();
    const payload = {
      ok: true,
      eligible,
      bypass,
      settings,
      siteKey,
      buildSequence,
      stateVersion: stampVersion,
    };
    lastPayload = payload;
    if (getTabStateVersion(tabId) !== stampVersion) continue;
    if (getSiteStateVersion(siteKey) !== stampSiteVersion) continue;
    const currentTab = await getEligibleTab(tabId);
    const currentSiteKey = currentTab ? extractHostname(currentTab.url) : '';
    if (currentSiteKey !== siteKey) continue;
    return { payload, matched: true };
  }
  return { payload: lastPayload, matched: false };
}

/**
 * The single follow-up path. A stale build asks for one correction; while a
 * correction runs, further requests only mark it to run once more. Every
 * waiter resolves with the last result, so stale is never terminal and no
 * awaiter hangs.
 */
function schedulePushCorrection(tabId) {
  const key = tabQueueKey(tabId);
  const existing = correctionEntryByKey.get(key);
  if (existing) {
    existing.more = true;
    return existing.promise;
  }
  let settleEntry;
  const promise = new Promise((resolve) => { settleEntry = resolve; });
  const entry = { promise, settle: settleEntry, more: false };
  correctionEntryByKey.set(key, entry);

  const step = () => {
    entry.more = false;
    runTabOp(tabId, () => pushTabStateInQueue(tabId, { maxAttempts: TAB_PUSH_BUILD_ATTEMPTS }))
      .then((result) => {
        if (entry.more) {
          step();
          return;
        }
        correctionEntryByKey.delete(key);
        entry.settle(result);
      }, () => {
        correctionEntryByKey.delete(key);
        entry.settle({ ok: false });
      });
  };
  step();
  return promise;
}

/** Coalesce event-driven pushes that are still waiting in the queue. */
function requestTabPush(tabId) {
  const key = tabQueueKey(tabId);
  const existing = pendingTabPushByKey.get(key);
  if (existing) return existing;
  const tracked = runTabOp(tabId, () => {
    pendingTabPushByKey.delete(key);
    return pushTabStateInQueue(tabId, { maxAttempts: TAB_PUSH_BUILD_ATTEMPTS });
  }).catch(() => null);
  pendingTabPushByKey.set(key, tracked);
  return tracked;
}

function pushTabState(tabId) {
  return runTabOp(tabId, () => pushTabStateInQueue(tabId, { maxAttempts: TAB_PUSH_BUILD_ATTEMPTS }));
}

async function sendTabState(tabId, payload) {
  await chrome.tabs.sendMessage(tabId, {
    type: 'APPLY_TAB_STATE',
    bypass: payload.bypass,
    settings: payload.settings,
    siteKey: payload.siteKey,
    buildSequence: payload.buildSequence,
    stateVersion: payload.stateVersion,
  });
}

async function pushTabStateInQueue(tabId, options = {}) {
  const maxAttempts = options.maxAttempts || TAB_PUSH_BUILD_ATTEMPTS;
  const tab = await getEligibleTab(tabId);
  if (!isEligibleTab(tab)) return { ok: false, error: 'unsupported' };

  const built = await buildTabStateInQueue(tabId, maxAttempts);
  if (!built.payload) return { ok: false, error: 'stale', queued: true };
  if (!built.matched) {
    schedulePushCorrection(tabId);
    return { ...built.payload, ok: true, queued: true };
  }

  try {
    await sendTabState(tabId, built.payload);
    return { ok: true, payload: built.payload, buildSequence: built.payload.buildSequence };
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['shared.js', 'player-actions.js', 'content-script.js'],
      });
    } catch {
      await injectMainWorldHook(tabId);
      return { ok: false, error: 'unreachable' };
    }
    const rebuilt = await buildTabStateInQueue(tabId, maxAttempts);
    if (!rebuilt.payload) return { ok: false, error: 'stale', queued: true };
    if (!rebuilt.matched) {
      schedulePushCorrection(tabId);
      return { ...rebuilt.payload, ok: true, queued: true };
    }
    try {
      await sendTabState(tabId, rebuilt.payload);
      return { ok: true, payload: rebuilt.payload, buildSequence: rebuilt.payload.buildSequence };
    } catch {
      await injectMainWorldHook(tabId);
      return { ok: false, error: 'unreachable' };
    }
  }
}

async function rehydrateAllTabs() {
  const tabs = await chrome.tabs.query({});
  const eligible = tabs.filter(t => isEligibleTab(t));
  const CONCURRENCY = 5;
  let i = 0;

  const next = () => {
    if (i >= eligible.length) return Promise.resolve();
    const tab = eligible[i++];
    return pushTabState(tab.id).then(next, next);
  };

  const workers = [];
  for (let w = 0; w < Math.min(CONCURRENCY, eligible.length); w++) {
    workers.push(next());
  }
  await Promise.all(workers);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!tabId || (changeInfo.status !== 'complete' && typeof changeInfo.url !== 'string')) return;
  void requestTabPush(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void runTabOp(tabId, async () => {
    clearTabBypassInQueue(tabId);
    await clearTabSessionInQueue(tabId);
  }).catch(() => {});
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  const snapshot = runTabOp(removedTabId, async () => {
    let session = tabSessionById.get(removedTabId) || null;
    if (!session && !isTabSessionDeleted(removedTabId)) {
      const persisted = await readPersistedTabSessions();
      if (!isTabSessionDeleted(removedTabId) && persisted[String(removedTabId)]) {
        session = normalizeSettings(persisted[String(removedTabId)]);
      }
    }
    const bypassSiteKey = tabBypassById.get(removedTabId);
    tabBypassById.delete(removedTabId);
    tabSessionById.delete(removedTabId);
    tabSessionDeletedIds.add(removedTabId);
    capDeletedTabIds();
    bumpTabStateVersion(removedTabId);
    await queuePersistTabSessions();
    return { session, bypassSiteKey };
  });
  void runTabOp(addedTabId, async () => {
    const { session, bypassSiteKey } = await snapshot;
    const untouched = getTabStateVersion(addedTabId) === 0;
    if (bypassSiteKey !== undefined && untouched && !tabBypassById.has(addedTabId)) {
      tabBypassById.set(addedTabId, bypassSiteKey);
      bumpTabStateVersion(addedTabId);
    }
    if (session && untouched && !tabSessionById.has(addedTabId) && !isTabSessionDeleted(addedTabId)) {
      await setTabSessionInQueue(addedTabId, session);
    }
  }).then(() => requestTabPush(addedTabId)).catch(() => {});
});

let rehydratePromise = null;
function scheduleRehydrate() {
  if (rehydratePromise) return rehydratePromise;
  rehydratePromise = rehydrateAllTabs().catch(() => {}).finally(() => { rehydratePromise = null; });
  return rehydratePromise;
}

chrome.runtime.onStartup.addListener(() => {
  void scheduleRehydrate();
});

chrome.runtime.onInstalled.addListener(() => {
  void scheduleRehydrate();
});

chrome.runtime.onStartup.addListener(() => {
  void pruneStaleTabSessionTombstones().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  void pruneStaleTabSessionTombstones().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  void runDevSectionImport();
});

chrome.runtime.onInstalled.addListener(() => {
  void runDevSectionImport();
});

try {
  void runDevSectionImport();
} catch {
}

try {
  void scheduleRehydrate().catch(() => {});
} catch {
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.type) return false;

  const reply = (work) => {
    work.then(sendResponse, (error) => {
      sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
    });
  };

  switch (message.type) {
    case 'GET_POPUP_STATE': {
      const tabId = Number(message.tabId);
      reply(runTabOp(tabId, async () => {
        await injectMainWorldHook(tabId);
        const built = await buildTabStateInQueue(tabId, TAB_POPUP_BUILD_ATTEMPTS);
        if (built.matched) return built.payload;
        schedulePushCorrection(tabId);
        return { ok: false, error: 'stale', queued: true };
      }));
      return true;
    }
    case 'GET_TAB_RUNTIME_STATE': {
      const runtimeTabId = sender.tab?.id || message.tabId;
      reply(runTabOp(runtimeTabId, async () => {
        const built = await buildTabStateInQueue(runtimeTabId, TAB_RUNTIME_BUILD_ATTEMPTS);
        if (built.matched) return built.payload;
        schedulePushCorrection(runtimeTabId);
        return { ok: false, error: 'stale', queued: true };
      }));
      return true;
    }
    case 'SET_SITE_SETTINGS': {
      const tabId = Number(message.tabId ?? sender.tab?.id);
      const patch = message.settings && typeof message.settings === 'object' ? message.settings : {};
      reply(runTabOp(tabId, async () => {
        const settings = message.siteKey
          ? await setStoredSiteSettings(message.siteKey, patch)
          : normalizeSettings(patch);
        await setTabSessionInQueue(tabId, settings);
        const push = await pushTabStateInQueue(tabId, { maxAttempts: TAB_PUSH_BUILD_ATTEMPTS });
        return { ok: true, settings, pushed: push.ok };
      }));
      return true;
    }
    case 'SET_TAB_BYPASS': {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) {
        reply(Promise.reject(new Error('Missing tabId.')));
        return true;
      }
      reply(runTabOp(tabId, async () => {
        const result = await setTabBypassInQueue(tabId, Boolean(message.bypass));
        if (result.error) return { ok: false, error: result.error };
        const push = await pushTabStateInQueue(tabId, { maxAttempts: TAB_PUSH_BUILD_ATTEMPTS });
        if (!push.payload && push.error === 'unsupported') schedulePushCorrection(tabId);
        const state = push.payload || { ok: false, error: 'stale', queued: true };
        return { ...state, pushed: push.ok, pushError: push.error || '' };
      }));
      return true;
    }
    case 'IMPORT_PLAYER_SECTIONS': {
      const entries = Array.isArray(message.entries) ? message.entries : null;
      if (!entries || entries.length === 0 || entries.length > 1000) {
        sendResponse({ ok: false, error: 'invalid_entries' });
        return false;
      }
      reply(importPlayerSections(entries));
      return true;
    }
    case 'SAVE_PLAYER_SECTION': {
      reply(queuePlayerSectionSave(message.entry).then((sections) => ({ ok: true, sections })));
      return true;
    }
    case 'ENSURE_TAB_HOOKS': {
      const tabId = Number(message.tabId || sender.tab?.id);
      if (!Number.isInteger(tabId) || tabId < 0) {
        reply(Promise.reject(new Error('Missing tabId.')));
        return true;
      }
      reply(runTabOp(tabId, async () => {
        await injectMainWorldHook(tabId);
        return pushTabStateInQueue(tabId, { maxAttempts: TAB_PUSH_BUILD_ATTEMPTS });
      }));
      return true;
    }
    default:
      sendResponse({ ok: false, error: 'unknown_message' });
      return false;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.siteSettings) {
    const newSettings = changes.siteSettings.newValue || {};
    const oldSettings = changes.siteSettings.oldValue || {};
    for (const changedSiteKey of new Set([...Object.keys(oldSettings), ...Object.keys(newSettings)])) {
      if (JSON.stringify(newSettings[changedSiteKey]) === JSON.stringify(oldSettings[changedSiteKey])) continue;
      bumpSiteStateVersion(changedSiteKey);
    }
    for (const siteKey of Object.keys(newSettings)) {
      if (JSON.stringify(newSettings[siteKey]) === JSON.stringify(oldSettings[siteKey])) continue;
      chrome.tabs.query({}, (tabs) => {
        tabs.forEach(tab => {
          if (!tab.url) return;
          try {
            if (new URL(tab.url).hostname.toLowerCase() !== siteKey) return;
          } catch {
            return;
          }
          void requestTabPush(tab.id);
        });
      });
    }
  }
  if (area === 'local' && changes.siteToggles) {
    const newToggles = changes.siteToggles.newValue || {};
    const oldToggles = changes.siteToggles.oldValue || {};
    const changedSiteKeys = new Set([...Object.keys(oldToggles), ...Object.keys(newToggles)]);
    for (const siteKey of changedSiteKeys) {
      const wasPresent = siteKey in oldToggles;
      const isPresent = siteKey in newToggles;
      if (wasPresent === isPresent && (!wasPresent || oldToggles[siteKey] === newToggles[siteKey])) continue;
      bumpSiteStateVersion(siteKey);
      if (!isPresent) {
        for (const markedTabId of [...tabBypassById.keys()]) {
          void runTabOp(markedTabId, () => {
            if (tabBypassById.get(markedTabId) !== siteKey) return;
            tabBypassById.delete(markedTabId);
            bumpTabStateVersion(markedTabId);
          }).catch(() => {});
        }
      }
      chrome.tabs.query({}, (tabs) => {
        tabs.forEach(tab => {
          if (!tab.url) return;
          try {
            if (new URL(tab.url).hostname.toLowerCase() !== siteKey) return;
          } catch {
            return;
          }
          void requestTabPush(tab.id);
        });
      });
    }
  }
});
