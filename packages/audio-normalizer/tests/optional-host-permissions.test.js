'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BG = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const shared = require(path.join(ROOT, 'shared.js'));
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function originHost(origin) {
  return String(origin || '').replace(/^[^/]+\/\//, '').replace(/\/\*$/, '');
}

function patternCovers(grantedPattern, origin) {
  if (grantedPattern === origin) return true;
  if (grantedPattern === '*://*/*') return true;
  if (grantedPattern === 'http://*/*') return String(origin).startsWith('http://');
  if (grantedPattern === 'https://*/*') return String(origin).startsWith('https://');
  const wildcard = String(grantedPattern).match(/^\*:\/\/\*\.(.+)\/\*$/);
  if (wildcard) {
    const host = originHost(origin);
    return host === wildcard[1] || host.endsWith('.' + wildcard[1]);
  }
  return false;
}

function createPermissions({ granted = [], grantOnRequest = true } = {}) {
  const grantedSet = new Set(granted);
  const requests = [];
  const addedListeners = [];
  const removedListeners = [];
  return {
    requests,
    grantedSet,
    async contains({ origins }) {
      return (origins || []).every((o) => [...grantedSet].some((g) => patternCovers(g, o)));
    },
    async request({ origins }) {
      requests.push(clone(origins));
      if (!grantOnRequest) return false;
      for (const o of origins || []) grantedSet.add(o);
      for (const fn of addedListeners) fn({ origins: clone(origins) });
      return true;
    },
    revoke(origins) {
      for (const o of origins) grantedSet.delete(o);
      for (const fn of removedListeners) fn({ origins: clone(origins) });
    },
    onAdded: { addListener: (fn) => addedListeners.push(fn) },
    onRemoved: { addListener: (fn) => removedListeners.push(fn) },
  };
}

function createStorage(initial = {}) {
  const store = clone(initial);
  const listeners = [];
  return {
    _listeners: listeners,
    async get(keys) {
      if (keys === null || keys === undefined) return clone(store);
      if (typeof keys === 'string') return { [keys]: clone(store[keys]) };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, clone(store[k])]));
      const out = {};
      for (const [k, def] of Object.entries(keys || {})) out[k] = k in store ? clone(store[k]) : clone(def);
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(store[k]), newValue: clone(v) };
        store[k] = clone(v);
      }
      for (const fn of [...listeners]) { try { fn(clone(changes), 'local'); } catch {} }
    },
    async remove(keys) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k];
    },
    onChanged: { addListener(fn) { listeners.push(fn); } },
  };
}

function loadBackground({ records = {}, globalDefault, tabUrl = 'https://example.com/watch', permissions } = {}) {
  const tab = { id: 7, url: tabUrl };
  const initial = { ...records };
  if (globalDefault !== undefined) initial[shared.GLOBAL_DEFAULT_KEY] = globalDefault;
  const storage = createStorage(initial);
  const session = createStorage({});
  const runtimeListeners = [];
  const calls = [];
  const registered = new Map();
  let installed = null;
  const frames = [{ frameId: 0, host: 'example.com', excluded: false, present: true }];
  const scripting = {
    async executeScript(opts) {
      calls.push({
        files: opts.files ? opts.files.slice() : null,
        funcName: opts.func ? opts.func.name : null,
        world: opts.world || 'ISOLATED',
        target: clone(opts.target),
      });
      if (opts.func && opts.func.name === 'installFrameGate') {
        return frames.map((f) => ({
          frameId: f.frameId,
          result: { host: f.host, excluded: f.excluded === true, present: f.present === true },
        }));
      }
      return [];
    },
    async getRegisteredContentScripts(filter) {
      let list = Array.from(registered.values());
      if (filter && Array.isArray(filter.ids)) list = list.filter((s) => filter.ids.includes(s.id));
      return clone(list);
    },
    async registerContentScripts(scripts) {
      for (const s of scripts) registered.set(s.id, clone(s));
    },
    async updateContentScripts(scripts) {
      for (const s of scripts) registered.set(s.id, clone(s));
    },
    async unregisterContentScripts(filter) {
      if (filter && Array.isArray(filter.ids)) for (const id of filter.ids) registered.delete(id);
      else registered.clear();
    },
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Set, Date, Math, Error, URL,
    chrome: {
      permissions,
      storage: {
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
        local: {
          get: (...a) => storage.get(...a),
          set: (...a) => storage.set(...a),
          remove: (...a) => storage.remove(...a),
        },
        session: {
          get: (...a) => session.get(...a),
          set: (...a) => session.set(...a),
          remove: (...a) => session.remove(...a),
        },
      },
      runtime: {
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        onStartup: { addListener() {} },
        onInstalled: { addListener: (fn) => { installed = fn; } },
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
      tabs: {
        query: async () => [tab],
        get: async () => ({ ...tab }),
        sendMessage: async () => ({ ok: true }),
        onUpdated: { addListener() {} },
        onRemoved: { addListener() {} },
      },
      scripting,
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.importScripts = () => { sandbox.TabNormalizerShared = shared; };
  vm.createContext(sandbox);
  vm.runInContext(BG, sandbox, { filename: 'background.js' });
  const sendMessage = (message, sender = {}) => new Promise((resolve) => {
    const ret = runtimeListeners[0](message, sender, resolve);
    if (ret !== true) resolve(undefined);
  });
  return {
    sendMessage, storage, session, registered, calls, permissions,
    runInstalled: async (reason = 'install') => { if (installed) await installed({ reason }); await settle(80); },
  };
}

function descriptor(bg) {
  return bg.registered.get('tab-normalizer-content-script') || null;
}

function requestedOrigins(permissions) {
  return permissions.requests.flat();
}

test('manifest: host access is optional, not required at install', () => {
  assert.equal(MANIFEST.host_permissions, undefined, 'no required host_permissions');
  assert.deepEqual(MANIFEST.optional_host_permissions, ['http://*/*', 'https://*/*']);
  assert.deepEqual(MANIFEST.permissions, ['storage', 'scripting'], 'api permissions unchanged');
  assert.equal(MANIFEST.version, '5.11.2');
});

test('per-site enable requests the site origins and activates when granted', async () => {
  const permissions = createPermissions({ grantOnRequest: true });
  const bg = loadBackground({ permissions });
  const res = await bg.sendMessage({
    type: 'SET_SITE_STATE', siteKey: 'example.com', tabId: 7, set: { enabled: true },
  });
  assert.equal(res.ok, true);
  assert.equal(res.enabled, true);
  assert.ok(requestedOrigins(permissions).includes('*://example.com/*'), 'site origin requested');
  const stored = await bg.storage.get('site:example.com');
  assert.equal(stored['site:example.com'].enabled, true, 'grant lets the site become active');
  await settle(100);
  const desc = descriptor(bg);
  assert.ok(desc && desc.matches.includes('*://example.com/*'), 'registration covers the granted site');
});

test('per-site enable denied by the user keeps the site inactive', async () => {
  const permissions = createPermissions({ grantOnRequest: false });
  const bg = loadBackground({ permissions });
  const res = await bg.sendMessage({
    type: 'SET_SITE_STATE', siteKey: 'example.com', tabId: 7, set: { enabled: true },
  });
  assert.equal(res.ok, false, 'denied enable is reported as failure');
  assert.match(String(res.error || ''), /Host permission was not granted/);
  const stored = await bg.storage.get('site:example.com');
  assert.ok(!stored['site:example.com'] || stored['site:example.com'].enabled !== true, 'site not stored active');
  const state = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'example.com' });
  assert.equal(state.enabled, false, 'site reads inactive');
  await settle(80);
  const desc = descriptor(bg);
  assert.ok(!desc || !desc.matches.some((m) => m.includes('example.com')), 'no registration for the denied site');
});

test('global default-on requests the broad http and https origins', async () => {
  const permissions = createPermissions({ grantOnRequest: true });
  const bg = loadBackground({ permissions, tabUrl: 'https://fresh.test/watch' });
  await settle(30);
  await bg.storage.set({ [shared.GLOBAL_DEFAULT_KEY]: true });
  await settle(120);
  const origins = requestedOrigins(permissions);
  assert.ok(origins.includes('http://*/*'), 'http broad origin requested');
  assert.ok(origins.includes('https://*/*'), 'https broad origin requested');
  const desc = descriptor(bg);
  assert.ok(desc, 'descriptor registered for global mode');
  assert.deepEqual(desc.matches, ['*://*/*'], 'global registration spans granted schemes');
});

test('migration on update enumerates enabled records and requests their origins', async () => {
  const permissions = createPermissions({ grantOnRequest: true });
  const rec = (enabled) => ({ enabled, gainDb: 1, seq: 1, mirror: enabled });
  const bg = loadBackground({
    permissions,
    tabUrl: 'https://a.test/watch',
    records: {
      'site:a.test': rec(true),
      'site:b.test': rec(true),
      'site:c.test': rec(false),
    },
  });
  await bg.runInstalled('update');
  const origins = requestedOrigins(permissions);
  assert.ok(origins.includes('*://a.test/*'), 'enabled a.test requested');
  assert.ok(origins.includes('*://b.test/*'), 'enabled b.test requested');
  assert.ok(!origins.includes('*://c.test/*'), 'disabled c.test not requested');
  const stored = await bg.storage.get(['site:a.test', 'site:b.test', 'site:c.test']);
  assert.equal(stored['site:a.test'].enabled, true, 'enabled record kept');
  assert.equal(stored['site:b.test'].enabled, true, 'enabled record kept');
  assert.equal(stored['site:c.test'].enabled, false, 'disabled record kept');
  const desc = descriptor(bg);
  assert.ok(desc && desc.matches.includes('*://a.test/*') && desc.matches.includes('*://b.test/*'), 'granted sites registered');
  assert.ok(!desc.matches.some((m) => m.includes('c.test')), 'disabled site not registered');
});

test('migration denied on update leaves records in place but inactive', async () => {
  const permissions = createPermissions({ grantOnRequest: false });
  const bg = loadBackground({
    permissions,
    tabUrl: 'https://a.test/watch',
    records: { 'site:a.test': { enabled: true, gainDb: 2, seq: 3, mirror: true } },
  });
  await bg.runInstalled('update');
  const stored = await bg.storage.get('site:a.test');
  assert.equal(stored['site:a.test'].enabled, true, 'record left in place');
  assert.equal(stored['site:a.test'].gainDb, 2, 'settings kept');
  const desc = descriptor(bg);
  assert.ok(!desc || !desc.matches.some((m) => m.includes('a.test')), 'no registration without grant');
  assert.ok(!bg.calls.some((c) => c.files && c.files.includes('page-hook.js')), 'no hook injection without grant');
});

test('revoking a host permission refreshes registration and blocks hook start', async () => {
  const permissions = createPermissions({
    granted: ['*://example.com/*', '*://www.example.com/*'],
    grantOnRequest: true,
  });
  const bg = loadBackground({
    permissions,
    records: { 'site:example.com': { enabled: true, gainDb: 0, seq: 1, mirror: true } },
  });
  await bg.runInstalled('install');
  const before = descriptor(bg);
  assert.ok(before && before.matches.includes('*://example.com/*'), 'registered while granted');
  permissions.revoke(['*://example.com/*', '*://www.example.com/*']);
  await settle(120);
  const after = descriptor(bg);
  assert.ok(!after || !after.matches.some((m) => m.includes('example.com')), 'registration dropped after revoke');
  const start = await bg.sendMessage(
    { type: 'CONTROL_HOOK', action: 'start', payload: {} },
    { tab: { id: 7, url: 'https://example.com/watch' }, frameId: 0 },
  );
  assert.equal(start.ok, false);
  assert.match(String(start.error || ''), /Host permission not granted/);
});

function loadPopup({ grant } = {}) {
  const elements = {};
  const handlers = {};
  const events = [];
  const el = (id) => ({
    id,
    textContent: '',
    checked: false,
    disabled: false,
    value: '0',
    dataset: {},
    addEventListener(name, fn) { handlers[id + ':' + name] = fn; },
  });
  const get = (id) => (elements[id] ||= el(id));
  const storedState = (enabled) => ({
    ok: true, enabled, gainDb: 0, targetLufs: -16, ceilingDb: -1,
    excluded: false, siteKey: 'example.com', seq: 2, seen: enabled,
    activation: { state: 'live' },
  });
  const sandbox = {
    document: { getElementById: get },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    chrome: {
      permissions: {
        request: async ({ origins }) => { events.push(['request', clone(origins)]); return grant; },
        contains: async () => grant,
      },
      tabs: {
        query: async () => [{ id: 7, url: 'https://example.com/watch' }],
        sendMessage: async () => ({
          ok: true, siteKey: 'example.com', enabled: true, gainDb: 0,
          hookAlive: false, hookActive: false, processing: false, lastError: '',
        }),
      },
      runtime: {
        sendMessage: async (msg) => {
          events.push(['message', msg.type]);
          if (msg.type === 'GET_SITE_STATE') return storedState(false);
          if (msg.type === 'SET_SITE_STATE') return storedState(Boolean(msg.set && msg.set.enabled));
          return { ok: true };
        },
      },
      storage: { onChanged: { addListener() {} } },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.TabNormalizerShared = shared;
  vm.createContext(sandbox);
  vm.runInContext(POPUP_JS, sandbox, { filename: 'popup.js' });
  return { toggle: get('toggle'), statusText: get('status-text'), handlers, events };
}

test('popup: switching a site on requests its host origins before saving', async () => {
  const popup = loadPopup({ grant: true });
  await settle(60);
  popup.events.length = 0;
  popup.toggle.checked = true;
  await popup.handlers['toggle:change']();
  await settle(60);
  const requestAt = popup.events.findIndex((e) => e[0] === 'request');
  const saveAt = popup.events.findIndex((e) => e[0] === 'message' && e[1] === 'SET_SITE_STATE');
  assert.ok(requestAt !== -1, 'permission requested');
  assert.ok(saveAt !== -1 && requestAt < saveAt, 'request precedes the enable save');
  assert.ok(popup.events[requestAt][1].includes('*://example.com/*'), 'site origin requested');
});

test('popup: a denied host request keeps the toggle off and sends no enable', async () => {
  const popup = loadPopup({ grant: false });
  await settle(60);
  popup.events.length = 0;
  popup.toggle.checked = true;
  await popup.handlers['toggle:change']();
  await settle(60);
  assert.ok(popup.events.some((e) => e[0] === 'request'), 'permission requested');
  assert.ok(!popup.events.some((e) => e[0] === 'message' && e[1] === 'SET_SITE_STATE'), 'no enable saved');
  assert.equal(popup.toggle.checked, false, 'toggle reverts off');
  assert.match(popup.statusText.textContent, /Host permission was not granted/);
});


