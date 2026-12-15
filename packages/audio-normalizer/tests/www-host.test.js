
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const shared = require(path.join(ROOT, 'shared.js'));
const source = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function patternCovers(pattern, url) {
  const parsed = /^\*\:\/\/([^\/]+)\/\*$/.exec(pattern);
  if (!parsed) return false;
  const host = new URL(url).hostname.toLowerCase();
  const rule = parsed[1].toLowerCase();
  return rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : host === rule;
}

function createStorage(initial) {
  const store = clone(initial);
  const listeners = [];
  return {
    _store: () => clone(store),
    async get(keys) {
      if (keys === null || keys === undefined) return clone(store);
      if (typeof keys === 'string') return { [keys]: clone(store[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) out[key] = clone(store[key]);
        return out;
      }
      const out = {};
      for (const [key, fallback] of Object.entries(keys || {})) {
        if (fallback !== undefined) out[key] = key in store ? clone(store[key]) : clone(fallback);
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: clone(store[key]), newValue: clone(value) };
        store[key] = clone(value);
      }
      for (const listener of [...listeners]) {
        try { listener(clone(changes), 'local'); } catch {}
      }
    },
    onChanged: {
      addListener(fn) { listeners.push(fn); },
      removeListener(fn) {
        const index = listeners.indexOf(fn);
        if (index >= 0) listeners.splice(index, 1);
      },
    },
  };
}

function loadBackground(storage) {
  const listeners = [];
  const registered = new Map();
  let installed = null;
  const scripting = {
    async getRegisteredContentScripts() { return [...registered.values()]; },
    async registerContentScripts(scripts) { for (const s of scripts) registered.set(s.id, clone(s)); },
    async updateContentScripts(scripts) { for (const s of scripts) registered.set(s.id, clone(s)); },
    async unregisterContentScripts(filter) {
      if (filter && filter.ids) for (const id of filter.ids) registered.delete(id);
      else registered.clear();
    },
    async executeScript() { return []; },
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Date, Math, Error, URL,
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a) },
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
      },
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
        onStartup: { addListener() {} },
        onInstalled: { addListener: (fn) => { installed = fn; } },
        sendMessage: async () => ({ ok: true }),
      },
      tabs: {
        query: async () => [],
        get: async () => ({ id: 7, url: 'https://www.tiktok.com/' }),
        sendMessage: async () => ({ ok: true }),
        onUpdated: { addListener() {} },
        onRemoved: { addListener() {} },
      },
      scripting,
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.importScripts = () => {
    sandbox.TabNormalizerShared = shared;
    sandbox.self.TabNormalizerShared = shared;
  };
  vm.createContext(sandbox);
  vm.runInContext(source('background.js'), sandbox, { filename: 'background.js' });
  const sendMessage = (message, sender = {}) => new Promise((resolve) => {
    const returned = listeners[0](message, sender, resolve);
    if (returned !== true) resolve(undefined);
  });
  return {
    registered,
    sendMessage,
    runInstalled: async () => { if (installed) await installed({ reason: 'update' }); await settle(60); },
  };
}

function fakeElement(id) {
  return {
    id, disabled: false, checked: false, value: '0', textContent: '', dataset: {}, attrs: {}, handlers: {},
    addEventListener(event, fn) { (this.handlers[event] = this.handlers[event] || []).push(fn); },
    async fire(event, ...args) { for (const fn of this.handlers[event] || []) await fn(...args); },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    getAttribute(key) { return this.attrs[key]; },
  };
}

function loadPopup({ tabUrl, runtimeSendMessage, tabsSendMessage }) {
  const elements = {
    'reset-btn': fakeElement('reset-btn'),
    toggle: fakeElement('toggle'),
    'gain-slider': fakeElement('gain-slider'),
    'gain-value': fakeElement('gain-value'),
    hostname: fakeElement('hostname'),
    'status-pill': fakeElement('status-pill'),
    'exclude-btn': fakeElement('exclude-btn'),
    'status-text': fakeElement('status-text'),
  };
  const sandbox = {
    console,
    setTimeout, clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    Promise, JSON, Object, Array, String, Number, Boolean, Math, Date, Error, URL,
    document: { getElementById: (id) => elements[id] || null },
    window: { addEventListener() {} },
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 7, url: tabUrl }],
        sendMessage: async (tabId, message, options) => tabsSendMessage(tabId, message, options),
      },
      runtime: { sendMessage: async (message) => runtimeSendMessage(message) },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source('shared.js'), sandbox, { filename: 'shared.js' });
  vm.runInContext(source('popup.js'), sandbox, { filename: 'popup.js' });
  return { sandbox, elements };
}

test('www host with an existing record is registered, so enabling settles in the popup', async () => {
  const storage = createStorage({
    'site:www.tiktok.com': { enabled: false, gainDb: 0, seq: 1, mirror: false, seen: true },
  });
  const bg = loadBackground(storage);
  await bg.runInstalled();
  const [registration] = [...bg.registered.values()];
  assert.ok(registration, 'a dynamic registration exists');
  assert.ok(
    registration.matches.some((pattern) => patternCovers(pattern, 'https://www.tiktok.com/')),
    'the registered script matches the www hostname',
  );

  const reachable = registration.matches.some((pattern) => patternCovers(pattern, 'https://www.tiktok.com/'));
  const popup = loadPopup({
    tabUrl: 'https://www.tiktok.com/',
    runtimeSendMessage: async (message) => {
      if (message.type === 'GET_SITE_STATE') {
        return { ok: true, enabled: false, gainDb: 0, excluded: false, siteKey: 'tiktok.com', seq: 1 };
      }
      if (message.type === 'SET_SITE_STATE') {
        return {
          ok: true, enabled: true, gainDb: 0, excluded: false, seen: true,
          siteKey: 'tiktok.com', seq: 2, activation: { state: 'live' },
        };
      }
      return { ok: true };
    },
    tabsSendMessage: async (_tabId, message) => {
      if (message.type !== 'GET_DOCUMENT_STATUS') return { ok: true };
      if (!reachable) throw new Error('Could not establish connection. Receiving end does not exist.');
      return {
        ok: true, siteKey: 'tiktok.com', enabled: true, gainDb: 0,
        hookAlive: true, hookActive: true, processing: true, unprocessed: 0,
        activating: false, lastError: '', indicator: 'green',
      };
    },
  });
  await settle(80);
  assert.equal(popup.elements.hostname.textContent, 'www.tiktok.com');
  await popup.elements.toggle.fire('change');
  await settle(100);
  assert.doesNotMatch(
    String(popup.elements['status-text'].textContent),
    /enabling on this tab/i,
    'the enable does not stay pending forever',
  );
  assert.equal(popup.elements['status-pill'].textContent, 'Active');
});

test('canonical key adoption reads a legacy site:www record under the bare key', async () => {
  const storage = createStorage({
    'site:www.tiktok.com': { enabled: true, gainDb: 3, seq: 4, mirror: true, seen: true },
  });
  const bg = loadBackground(storage);
  const state = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'www.tiktok.com' });
  assert.equal(state.siteKey, 'tiktok.com');
  assert.equal(state.enabled, true);
  assert.equal(state.gainDb, 3);
  assert.equal(storage._store()['site:tiktok.com'].gainDb, 3, 'adopted under the canonical key');
});

test('site key derivation is idempotent across raw hosts and canonical keys', () => {
  for (const host of ['www.tiktok.com', 'tiktok.com', 'www.youtube.com', 'youtube.com']) {
    assert.equal(shared.getSiteKey(shared.getSiteKey(host)), shared.getSiteKey(host));
  }
});
