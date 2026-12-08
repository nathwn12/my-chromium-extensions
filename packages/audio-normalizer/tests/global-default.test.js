'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BG = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const CS = fs.readFileSync(path.join(ROOT, 'content-script.js'), 'utf8');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const WORKLET = fs.readFileSync(path.join(ROOT, 'audio', 'normalizer-worklet.js'), 'utf8').replace(/\r\n/g, '\n');
const shared = require(path.join(ROOT, 'shared.js'));
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function createStorage(initial = {}) {
  const store = clone(initial);
  return {
    async get(keys) {
      if (keys === null || keys === undefined) return clone(store);
      if (typeof keys === 'string') return { [keys]: clone(store[keys]) };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, clone(store[k])]));
      const out = {};
      for (const [k, def] of Object.entries(keys || {})) out[k] = k in store ? clone(store[k]) : clone(def);
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) store[k] = clone(v);
    },
    async remove(keys) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k];
    },
  };
}

function loadBackground({ records = {}, globalDefault, tabUrl = 'https://fresh.test/watch' } = {}) {
  const tab = { id: 7, url: tabUrl };
  const initial = { ...records };
  if (globalDefault !== undefined) initial[shared.GLOBAL_DEFAULT_KEY] = globalDefault;
  const storage = createStorage(initial);
  const session = createStorage({});
  const runtimeListeners = [];
  const messages = [];
  const calls = [];
  const regCalls = [];
  const registered = new Map();
  let startup = null;
  let installed = null;
  let updated = null;
  const frames = [{ frameId: 0, host: 'fresh.test', excluded: false, present: true }];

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
      regCalls.push({ kind: 'register', scripts: clone(scripts) });
      for (const s of scripts) registered.set(s.id, clone(s));
    },
    async updateContentScripts(scripts) {
      regCalls.push({ kind: 'update', scripts: clone(scripts) });
      for (const s of scripts) registered.set(s.id, clone(s));
    },
    async unregisterContentScripts(filter) {
      regCalls.push({ kind: 'unregister', ids: filter && Array.isArray(filter.ids) ? filter.ids.slice() : null });
      if (filter && Array.isArray(filter.ids)) for (const id of filter.ids) registered.delete(id);
      else registered.clear();
    },
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Set, Date, Math, Error, URL,
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: {
          get: (...a) => storage.get(...a),
          set: (...a) => storage.set(...a),
          remove: (...a) => storage.remove(...a),
          onChanged: { addListener() {} },
        },
        session: {
          get: (...a) => session.get(...a),
          set: (...a) => session.set(...a),
          remove: (...a) => session.remove(...a),
        },
      },
      runtime: {
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        onStartup: { addListener: (fn) => { startup = fn; } },
        onInstalled: { addListener: (fn) => { installed = fn; } },
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
      tabs: {
        query: async () => [tab],
        get: async () => ({ ...tab }),
        sendMessage: async (tabId, msg, options) => {
          messages.push({ tabId, msg, options });
          return { ok: true };
        },
        onUpdated: { addListener: (fn) => { updated = fn; } },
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
    sendMessage, storage, session, registered, regCalls, calls, messages, sandbox,
    runInstalled: async () => { if (installed) await installed({ reason: 'install' }); },
    runStartup: async () => { if (startup) await startup(); },
    runUpdated: async () => { if (updated) await updated(7, { status: 'complete' }, tab); },
  };
}

test('global default on registers a non-excluded host through a dynamic broad match', async () => {
  const bg = loadBackground({
    globalDefault: true,
    records: {
      'site:blocked.test': { enabled: false, gainDb: 0, seq: 1, mirror: false, excluded: true },
    },
  });
  await bg.runInstalled();
  await settle();
  const descriptors = Array.from(bg.registered.values());
  assert.equal(descriptors.length, 2, 'both descriptors exist');
  for (const descriptor of descriptors) {
    assert.deepEqual(descriptor.matches, ['*://*/*'], 'all http and https hosts are covered dynamically');
    assert.ok(!descriptor.matches.includes('<all_urls>'), 'the literal all_urls token is never used');
    assert.ok(descriptor.excludeMatches.includes('*://*.blocked.test/*'), 'exclusions survive the broad match');
  }
  assert.equal(MANIFEST.content_scripts, undefined, 'no static content script');
  assert.deepEqual(MANIFEST.permissions, ['storage', 'scripting'], 'no new permission');
});

test('an excluded host stays unregistered and unarmed under the global default', async () => {
  const bg = loadBackground({
    globalDefault: true,
    records: {
      'site:blocked.test': { enabled: true, gainDb: 0, seq: 1, mirror: true, excluded: true },
    },
  });
  await bg.runInstalled();
  await settle();
  const descriptor = bg.registered.get('tab-normalizer-content-script');
  assert.ok(descriptor, 'the descriptor exists for other hosts');
  assert.ok(descriptor.excludeMatches.includes('*://*.blocked.test/*'));
  assert.ok(!descriptor.matches.some((m) => m.includes('blocked.test')), 'the excluded host has no positive match');
  const state = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'www.blocked.test' });
  assert.equal(state.enabled, false, 'exclusion wins at the state read');
  assert.equal(state.excluded, true);
  const injected = await bg.sendMessage(
    { type: 'INJECT_PAGE_HOOK' },
    { tab: { id: 7, url: 'https://www.blocked.test/' }, frameId: 0 },
  );
  assert.equal(injected.ok, false, 'the exclusion gate still refuses the hook');
});

test('an explicit per-site off wins over the global default and survives a toggle', async () => {
  const bg = loadBackground({
    globalDefault: true,
    records: {
      'site:quiet.test': { enabled: false, seen: true, gainDb: 2, seq: 1, mirror: false },
      'site:auto.test': { enabled: false, gainDb: 0, seq: 1, mirror: false },
    },
  });
  const off = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'quiet.test' });
  assert.equal(off.enabled, false, 'an existing explicit override stays off');
  const on = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'auto.test' });
  assert.equal(on.enabled, true, 'a host without an override follows the global default');
  const toggled = await bg.sendMessage({
    type: 'SET_SITE_STATE', hostname: 'auto.test', tabId: 7, set: { enabled: false },
  });
  assert.equal(toggled.enabled, false);
  const stored = await bg.storage.get('site:auto.test');
  assert.equal(stored['site:auto.test'].seen, true, 'the toggle records an explicit override');
  const after = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'auto.test' });
  assert.equal(after.enabled, false, 'the override wins on the next read');
});

test('DRM and CORS fallbacks stay unprocessed while the global default arms through pending', async () => {
  assert.ok(HOOK.includes("e.name === 'InvalidStateError'"), 'the capture failure guard stays');
  assert.ok(HOOK.includes('unmanagedMediaElements.add(mediaElement)'), 'a failed capture stays unprocessed');
  assert.ok(HOOK.includes('__tnWebAudio'), 'page-owned Web Audio stays unmanaged');
  assert.ok(!/createMediaElementSource/.test(BG), 'background never touches media');
  assert.ok(!/createMediaElementSource/.test(CS), 'content script never touches media');
  const bg = loadBackground({ globalDefault: true });
  await bg.runStartup();
  await settle();
  const pending = await bg.session.get(shared.PENDING_SESSION_KEY || 'tnPendingSessions');
  assert.ok(pending && pending.tnPendingSessions, 'a pending session was written');
  assert.ok(bg.messages.some((entry) => entry.msg && entry.msg.type === 'SET_DOCUMENT_STATE'
    && entry.msg.transient === true), 'the pending path delivered the state');
  assert.ok(bg.calls.some((entry) => entry.files && entry.files.includes('page-hook.js')),
    'the existing pending arm injected the hook');
});

test('DSP target constants are -16 LUFS integrated and -1 dBTP', () => {
  assert.match(WORKLET, /^const TARGET_LUFS_DEFAULT = -16;$/m, 'integrated target moved to -16 LUFS');
  assert.match(WORKLET, /^const CEILING_DB = -1;$/m, 'ceiling stays at -1 dB');
  assert.match(WORKLET, /^const TP_DETECTOR_MARGIN_DB = 1\.0;$/m, '1 dB true-peak margin stays');
  assert.match(WORKLET, /^const LOOKAHEAD_SECONDS = 0\.005;$/m, '5 ms lookahead stays');
  assert.ok(/registerProcessor\('loudness-normalizer'/.test(WORKLET), 'worklet limiter stays');
});
