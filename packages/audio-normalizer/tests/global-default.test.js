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
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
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

test('knobs: legacy tiktok record backfills family target on GET_SITE_STATE, trim kept', async () => {
  const bg = loadBackground({ records: { 'site:tiktok.com': { enabled: true, gainDb: 4, seq: 1, mirror: true } } });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'tiktok.com' });
  assert.equal(res.targetLufs, -16, 'tiktok default is -16 like every site');
  assert.equal(res.ceilingDb, -1, 'default ceiling');
  assert.equal(res.gainDb, 4, 'stored trim untouched');
});

test('knobs: unknown site defaults to -16 target and -1 ceiling', async () => {
  const bg = loadBackground({ records: { 'site:example.com': { enabled: true, gainDb: 2, seq: 1, mirror: true } } });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'example.com' });
  assert.equal(res.targetLufs, -16);
  assert.equal(res.ceilingDb, -1);
});

test('knobs: SET_SITE_STATE persists explicit values and clamps extremes', async () => {
  const bg = loadBackground({ records: { 'site:youtube.com': { enabled: true, gainDb: 1, seq: 1, mirror: true } } });
  const r1 = await bg.sendMessage({ type: 'SET_SITE_STATE', siteKey: 'youtube.com', tabId: 1, set: { targetLufs: -20, ceilingDb: -3 } });
  assert.equal(r1.targetLufs, -20);
  assert.equal(r1.ceilingDb, -3);
  let stored = await bg.storage.get(['site:youtube.com']);
  assert.equal(stored['site:youtube.com'].targetLufs, -20, 'explicit target preserved in storage');
  assert.equal(stored['site:youtube.com'].ceilingDb, -3);
  assert.equal(stored['site:youtube.com'].gainDb, 1, 'trim untouched by knob writes');
  const r2 = await bg.sendMessage({ type: 'SET_SITE_STATE', siteKey: 'youtube.com', tabId: 1, set: { targetLufs: 0, ceilingDb: 5 } });
  assert.equal(r2.targetLufs, -11, 'target clamped to range max');
  assert.equal(r2.ceilingDb, -0.5, 'ceiling clamped to range max');
  stored = await bg.storage.get(['site:youtube.com']);
  assert.equal(stored['site:youtube.com'].targetLufs, -11);
  assert.equal(stored['site:youtube.com'].ceilingDb, -0.5);
});

test('music isolation: youtube record does not adopt into music state', async () => {
  const bg = loadBackground({ records: { 'site:youtube.com': { enabled: true, gainDb: 5, targetLufs: -20, ceilingDb: -3, seq: 3, mirror: true } } });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' });
  assert.equal(res.enabled, false, 'music is not enabled by the youtube record');
  assert.equal(res.gainDb, 0, 'music does not adopt youtube trim');
  assert.equal(res.targetLufs, -16, 'music does not adopt youtube target');
  assert.equal(res.ceilingDb, -1, 'music does not adopt youtube ceiling');
});

test('music isolation: own explicit record on music is preserved', async () => {
  const bg = loadBackground({ records: { 'site:music.youtube.com': { enabled: true, gainDb: 2, targetLufs: -18, ceilingDb: -2.5, seq: 1, mirror: true } } });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' });
  assert.equal(res.enabled, true, 'own opt-in enables music');
  assert.equal(res.gainDb, 2);
  assert.equal(res.targetLufs, -18, 'explicit music target preserved');
  assert.equal(res.ceilingDb, -2.5, 'explicit music ceiling preserved');
});

test('music isolation: explicit youtube exclusion still covers music', async () => {
  const bg = loadBackground({ records: { 'site:youtube.com': { enabled: true, gainDb: 0, seq: 1, mirror: true, excluded: true } } });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' });
  assert.equal(res.excluded, true, 'ancestor exclusion preserved');
  assert.equal(res.enabled, false);
});

test('music isolation: hook control from music is refused without own opt-in', async () => {
  const bg = loadBackground({ records: { 'site:youtube.com': { enabled: true, gainDb: 0, seq: 1, mirror: true } }, tabUrl: 'https://music.youtube.com/watch' });
  const res = await bg.sendMessage(
    { type: 'CONTROL_HOOK', action: 'start', payload: {} },
    { tab: { id: 7, url: 'https://music.youtube.com/watch' }, frameId: 0 },
  );
  assert.equal(res.error, 'Site is excluded.', 'music frame control refused without own opt-in');
});

test('music isolation: hook control from music passes the gate with own opt-in', async () => {
  const bg = loadBackground({ records: { 'site:music.youtube.com': { enabled: true, gainDb: 0, seq: 1, mirror: true } }, tabUrl: 'https://music.youtube.com/watch' });
  const res = await bg.sendMessage(
    { type: 'CONTROL_HOOK', action: 'start', payload: {} },
    { tab: { id: 7, url: 'https://music.youtube.com/watch' }, frameId: 0 },
  );
  assert.notEqual(res.error, 'Site is excluded.', 'own opt-in music frame reaches the hook');
});

test('music isolation: global default does not arm music without own opt-in', async () => {
  const bg = loadBackground({ globalDefault: true, records: {}, tabUrl: 'https://music.youtube.com/watch' });
  await bg.runInstalled();
  await settle();
  assert.ok(!bg.messages.some((m) => m.msg?.type === 'SET_DOCUMENT_STATE'), 'no global arm reaches a music tab');
});

test('music isolation: global default arms music with own opt-in', async () => {
  const bg = loadBackground({ globalDefault: true, records: { 'site:music.youtube.com': { enabled: true, gainDb: 1, seq: 1, mirror: true } }, tabUrl: 'https://music.youtube.com/watch' });
  await bg.runInstalled();
  await settle();
  assert.ok(bg.messages.some((m) => m.msg?.type === 'SET_DOCUMENT_STATE'), 'opted-in music tab is armed');
});

test('registration shrink: deleting the highest-seq record re-derives instead of wedging', async () => {
  const bg = loadBackground({
    records: {
      'site:alpha.test': { enabled: true, gainDb: 0, seq: 5, mirror: true },
      'site:beta.test': { enabled: true, gainDb: 0, seq: 2, mirror: true },
    },
  });
  await bg.runInstalled();
  await settle();
  const before = bg.registered.get('tab-normalizer-content-script');
  assert.ok(before, 'descriptor registered');
  assert.ok(before.matches.some((m) => m.includes('alpha.test')), 'alpha matched before deletion');
  await bg.storage.remove(['site:alpha.test']);
  await bg.sendMessage({ type: 'SET_SITE_STATE', siteKey: 'beta.test', tabId: 1, set: { gainDb: 1 } });
  await bg.runInstalled();
  await settle();
  const after = bg.registered.get('tab-normalizer-content-script');
  assert.ok(after, 'descriptor still registered for the survivor');
  assert.ok(!after.matches.some((m) => m.includes('alpha.test')), 'deleted highest-seq record leaves the matches');
  assert.ok(after.matches.some((m) => m.includes('beta.test')), 'survivor stays matched');
});

test('music isolation: global default alone never enables music at GET', async () => {
  const bg = loadBackground({ globalDefault: true, records: {}, tabUrl: 'https://music.youtube.com/watch' });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' });
  assert.equal(res.enabled, false, 'global default does not enable music without own opt-in');
  const ordinary = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'fresh.test' });
  assert.equal(ordinary.enabled, true, 'ordinary host still follows the global default');
});

test('music isolation: youtube enabled plus global default still leaves music off', async () => {
  const bg = loadBackground({ globalDefault: true, records: { 'site:youtube.com': { enabled: true, gainDb: 3, seq: 1, mirror: true } }, tabUrl: 'https://music.youtube.com/watch' });
  const res = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' });
  assert.equal(res.enabled, false, 'music off despite youtube enabled and global on');
  const yt = await bg.sendMessage({ type: 'GET_SITE_STATE', hostname: 'youtube.com' });
  assert.equal(yt.enabled, true, 'youtube itself stays on');
});

test('music isolation: own opt-in wins over global-off and loses to ancestor exclusion', async () => {
  const on = loadBackground({ globalDefault: false, records: { 'site:music.youtube.com': { enabled: true, gainDb: 1, seq: 1, mirror: true } } });
  assert.equal((await on.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' })).enabled, true, 'own enabled wins with global off');
  const blocked = loadBackground({ globalDefault: true, records: {
    'site:music.youtube.com': { enabled: true, gainDb: 1, seq: 1, mirror: true },
    'site:youtube.com': { enabled: false, gainDb: 0, seq: 1, mirror: false, excluded: true },
  } });
  const res = await blocked.sendMessage({ type: 'GET_SITE_STATE', hostname: 'music.youtube.com' });
  assert.equal(res.enabled, false, 'ancestor explicit exclusion beats own opt-in');
  assert.equal(res.excluded, true, 'excluded reported');
});

test('music isolation: TOGGLE_SITE with global on opts music in on first click', async () => {
  const bg = loadBackground({ globalDefault: true, records: {} });
  const res = await bg.sendMessage({ type: 'TOGGLE_SITE', hostname: 'music.youtube.com' });
  assert.equal(res.enabled, true, 'first toggle from global-inherited-off turns music on');
  const stored = await bg.storage.get(['site:music.youtube.com']);
  assert.equal(stored['site:music.youtube.com'].enabled, true, 'own opt-in record persisted');
  const again = await bg.sendMessage({ type: 'TOGGLE_SITE', hostname: 'music.youtube.com' });
  assert.equal(again.enabled, false, 'second toggle turns the own opt-in off');
});

test('music isolation F6: legacy-only youtube enable still excludes music in registration', async () => {
  const bg = loadBackground({ records: { activeSites: { 'youtube.com': true } } });
  await bg.runInstalled();
  await settle();
  const descriptors = Array.from(bg.registered.values());
  assert.ok(descriptors.length > 0, 'descriptors registered');
  for (const descriptor of descriptors) {
    assert.ok(descriptor.excludeMatches.includes('*://*.music.youtube.com/*'),
      'music excluded when only legacy youtube is enabled');
  }
});

test('music isolation F6: explicit legacy music enable is not excluded', async () => {
  const bg = loadBackground({ records: { activeSites: { 'youtube.com': true, 'music.youtube.com': true } } });
  await bg.runInstalled();
  await settle();
  const descriptor = bg.registered.get('tab-normalizer-content-script');
  assert.ok(descriptor, 'descriptor registered');
  assert.ok(!descriptor.excludeMatches.includes('*://*.music.youtube.com/*'),
    'own legacy opt-in keeps music registered');
});
