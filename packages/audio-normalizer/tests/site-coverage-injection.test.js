'use strict';
// Static, silent regressions for site coverage: R1 (all-frame MAIN arming on
// enable/startup/pending) and R2 (a second MAIN document_start descriptor).
// No browser, no audio device, no playback. The worker is evaluated in a VM
// with a fake chrome API; assertions read the calls the worker actually made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BG = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const shared = require(path.join(ROOT, 'shared.js'));
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function createStorage(initial = {}) {
  const store = clone(initial);
  const listeners = [];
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

function loadBackground({ records = {}, frames = [], tabUrl = 'https://top.test/watch', session = {} } = {}) {
  const tabId = 7;
  const tab = { id: tabId, url: tabUrl };
  const calls = [];
  const regCalls = [];
  const registered = new Map();
  const runtimeListeners = [];
  const goneIds = new Set(frames.filter((f) => f.gone === true).map((f) => f.frameId));
  let startup = null;
  let installed = null;
  let updated = null;
  const storage = createStorage(records);
  const sessionArea = createStorage(session);

  function framesFor(target) {
    if (target && target.allFrames) return frames;
    if (target && Array.isArray(target.frameIds)) return frames.filter((f) => target.frameIds.includes(f.frameId));
    return frames.filter((f) => f.frameId === 0);
  }

  const scripting = {
    async executeScript(opts) {
      calls.push({
        files: opts.files ? opts.files.slice() : null,
        funcName: opts.func ? opts.func.name : null,
        world: opts.world || 'ISOLATED',
        target: clone(opts.target),
        args: clone(opts.args),
      });
      if (opts.func && opts.func.name === 'installFrameGate') {
        return framesFor(opts.target).map((f) => ({
          frameId: f.frameId,
          result: { host: f.host, excluded: f.excluded === true, present: f.present === true },
        }));
      }
      if (opts.files && opts.files.includes('page-hook.js')) {
        const ids = (opts.target && opts.target.frameIds) || [];
        if (ids.some((id) => goneIds.has(id))) throw new Error('Frame was removed');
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
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Date, Math, Error, URL,
    chrome: {
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a), remove: (...a) => storage.remove(...a) },
        session: { get: (...a) => sessionArea.get(...a), set: (...a) => sessionArea.set(...a), remove: (...a) => sessionArea.remove(...a) },
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
      },
      runtime: {
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        onStartup: { addListener: (fn) => { startup = fn; } },
        onInstalled: { addListener: (fn) => { installed = fn; } },
        getURL: (p) => `chrome-extension://test-id/${p}`,
      },
      tabs: {
        query: async () => [tab],
        get: async () => ({ ...tab }),
        sendMessage: async () => ({ ok: true }),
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
  const hookCalls = () => calls.filter((c) => c.files && c.files.includes('page-hook.js'));
  return {
    calls, regCalls, registered, storage, hookCalls, sendMessage, tabId,
    matchesDerivation: (current, wanted) => sandbox.registrationMatchesDerivation(current, wanted),
    runStartup: async () => { if (startup) await startup(); },
    runInstalled: async (reason = 'install') => { if (installed) await installed({ reason }); },
    runUpdated: async () => { if (updated) await updated(tabId, { status: 'complete' }, tab); },
  };
}

const baseFrames = () => [
  { frameId: 0, host: 'top.test', excluded: false, present: false },
  { frameId: 3, host: 'player.example', excluded: false, present: true },
  { frameId: 5, host: 'blocked.test', excluded: true, present: true },
  { frameId: 'opaque', host: 'opaque.test', excluded: false, present: true },
];
const enabledRecord = { enabled: true, gainDb: 0, seq: 1, mirror: true };

test('R1: first enable arms every non-excluded numeric frame, not just the sender frame', async () => {
  const bg = loadBackground({
    records: { 'site:top.test': { enabled: false, gainDb: 0, seq: 1, mirror: false } },
    frames: baseFrames(),
    tabUrl: 'https://top.test/watch',
  });
  const res = await bg.sendMessage(
    { type: 'SET_SITE_STATE', siteKey: 'top.test', tabId: 7, set: { enabled: true } },
    { tab: { id: 7, url: 'https://top.test/watch' }, frameId: 0 },
  );
  await settle();
  assert.equal(res.ok, true);
  assert.equal(res.activation.state, 'live');
  const hooks = bg.hookCalls();
  assert.ok(hooks.length > 0, 'the page hook was injected');
  assert.equal(hooks[0].world, 'MAIN');
  assert.deepEqual(hooks[0].target, { tabId: 7, frameIds: [0, 3] }, 'all eligible frames, excluded and non-numeric frames absent');
  const gate = bg.calls.find((c) => c.funcName === 'installFrameGate' && c.world === 'MAIN' && c.target.allFrames === true);
  assert.ok(gate, 'the MAIN exclusion gate ran across all frames');
  assert.ok(bg.calls.indexOf(gate) < bg.calls.indexOf(hooks[0]), 'the gate precedes injection');
  assert.ok(bg.calls.some((c) => c.funcName === 'installFrameGate' && c.world === 'ISOLATED' && c.target.allFrames === true), 'the ISOLATED path is unchanged');
});

test('R1: a pending-session apply arms all eligible frames of the tab', async () => {
  const bg = loadBackground({
    records: { 'site:top.test': { enabled: false, gainDb: 0, seq: 1, mirror: false } },
    frames: baseFrames(),
    session: { tnPendingSessions: { version: 1, states: { '7': { siteKey: 'top.test', enabled: true, gainDb: 6 } } } },
    tabUrl: 'https://top.test/watch',
  });
  await bg.runUpdated();
  await settle();
  const hooks = bg.hookCalls();
  assert.ok(hooks.length > 0, 'the pending session armed the page hook');
  assert.deepEqual(hooks[0].target, { tabId: 7, frameIds: [0, 3] }, 'same all-frame target as the enable path');
  assert.equal(hooks[0].world, 'MAIN');
});

test('R1: startup re-injection arms all eligible frames of an enabled site tab', async () => {
  const bg = loadBackground({
    records: { 'site:top.test': enabledRecord },
    frames: baseFrames(),
    tabUrl: 'https://top.test/watch',
  });
  await bg.runStartup();
  await settle();
  const hooks = bg.hookCalls();
  assert.ok(hooks.length > 0, 'startup armed the page hook');
  assert.deepEqual(hooks[0].target, { tabId: 7, frameIds: [0, 3] });
  assert.equal(hooks[0].world, 'MAIN');
});

test('R1: a disappearing frame is retried frame-by-frame and never aborts the arm', async () => {
  const frames = baseFrames();
  frames[1].gone = true; // frame 3 vanishes between the gate and the batch injection
  const bg = loadBackground({
    records: { 'site:top.test': { enabled: false, gainDb: 0, seq: 1, mirror: false } },
    frames,
    tabUrl: 'https://top.test/watch',
  });
  const res = await bg.sendMessage(
    { type: 'SET_SITE_STATE', siteKey: 'top.test', tabId: 7, set: { enabled: true } },
    { tab: { id: 7, url: 'https://top.test/watch' }, frameId: 0 },
  );
  await settle();
  assert.equal(res.ok, true, 'the enable still succeeds');
  const hooks = bg.hookCalls();
  assert.deepEqual(hooks[0].target, { tabId: 7, frameIds: [0, 3] }, 'the batch attempt still targets every eligible frame');
  const perFrame = hooks.slice(1).map((c) => c.target.frameIds);
  assert.ok(perFrame.some((ids) => ids.length === 1 && ids[0] === 0), 'frame 0 retried on its own');
  assert.ok(perFrame.some((ids) => ids.length === 1 && ids[0] === 3), 'the vanished frame was attempted on its own');
});

test('R1: an all-excluded tab gets no page hook at all', async () => {
  const bg = loadBackground({
    records: { 'site:top.test': { enabled: false, gainDb: 0, seq: 1, mirror: false } },
    frames: [
      { frameId: 0, host: 'top.test', excluded: true, present: true },
      { frameId: 3, host: 'player.example', excluded: true, present: true },
    ],
    tabUrl: 'https://top.test/watch',
  });
  const res = await bg.sendMessage(
    { type: 'SET_SITE_STATE', siteKey: 'top.test', tabId: 7, set: { enabled: true } },
    { tab: { id: 7, url: 'https://top.test/watch' }, frameId: 0 },
  );
  await settle();
  assert.equal(res.ok, true);
  assert.deepEqual(bg.hookCalls(), [], 'no excluded frame receives the hook');
});

test('R2: two descriptors share one derivation, exact+www matches, and the same exclusions', async () => {
  const bg = loadBackground({
    records: {
      'site:top.test': enabledRecord,
      'site:blocked.test': { ...enabledRecord, excluded: true },
      'site:never.test': { enabled: false, gainDb: 0, seq: 1, mirror: false },
    },
  });
  await bg.runInstalled();
  await settle();
  assert.equal(bg.registered.size, 2, 'ISOLATED and MAIN descriptors are both registered');
  const isolated = bg.registered.get('tab-normalizer-content-script');
  const main = bg.registered.get('tab-normalizer-page-hook');
  assert.ok(isolated && main, 'both IDs exist');
  assert.deepEqual(isolated.js, ['shared.js', 'content-script.js']);
  assert.equal(isolated.world, 'ISOLATED');
  assert.deepEqual(main.js, ['page-hook.js'], 'the MAIN descriptor loads only the hook');
  assert.equal(main.world, 'MAIN');
  for (const descriptor of [isolated, main]) {
    assert.equal(descriptor.runAt, 'document_start');
    assert.equal(descriptor.allFrames, true);
    assert.equal(descriptor.matchOriginAsFallback, true);
    assert.equal(descriptor.persistAcrossSessions, true);
    assert.deepEqual(descriptor.matches, ['*://top.test/*', '*://www.top.test/*'], 'enabled host, exact + www only');
    assert.deepEqual(descriptor.excludeMatches, ['*://*.blocked.test/*'], 'excluded host, same list in both');
    assert.ok(descriptor.matches.every((m) => !m.startsWith('*://*.')), 'no subdomain wildcard (R3 rejected)');
  }
  assert.deepEqual(main.matches, isolated.matches, 'one derivation feeds both');
  assert.deepEqual(main.excludeMatches, isolated.excludeMatches);
});

test('R2: seen-but-off hosts are registered; exclusion changes update both descriptors in sync', async () => {
  const bg = loadBackground({
    records: {
      'site:top.test': enabledRecord,
      'site:seen.test': { enabled: false, seen: true, gainDb: 0, seq: 1, mirror: false },
      'site:never.test': { enabled: false, gainDb: 0, seq: 1, mirror: false },
    },
  });
  await bg.runInstalled();
  await settle();
  for (const descriptor of bg.registered.values()) {
    assert.ok(descriptor.matches.includes('*://seen.test/*'), 'a seen host is covered');
    assert.ok(!descriptor.matches.some((m) => m.includes('never.test')), 'a never-seen host is not');
  }
  await bg.sendMessage({ type: 'SET_SITE_STATE', siteKey: 'seen.test', set: { excluded: true } });
  await settle();
  assert.equal(bg.registered.size, 2, 'both descriptors survive the exclusion change');
  for (const descriptor of bg.registered.values()) {
    assert.deepEqual(descriptor.matches, ['*://top.test/*', '*://www.top.test/*'], 'the excluded host is gone from matches');
    assert.deepEqual(descriptor.excludeMatches, ['*://*.seen.test/*'], 'and present as an exclusion');
  }
});

test('R2: zero matches unregisters both IDs; a later enable registers both again', async () => {
  const bg = loadBackground({
    records: { 'site:blocked.test': { ...enabledRecord, excluded: true } },
  });
  await bg.runInstalled();
  await settle();
  assert.equal(bg.registered.size, 0, 'no descriptors for an idle-only store');
  await bg.sendMessage({ type: 'SET_SITE_STATE', siteKey: 'fresh.test', set: { enabled: true } });
  await settle();
  assert.deepEqual(
    [...bg.registered.keys()].sort(),
    ['tab-normalizer-content-script', 'tab-normalizer-page-hook'],
    'an enable rebuilds both descriptors',
  );
});

test('R2: an unchanged store reconciles without rewriting either descriptor', async () => {
  const bg = loadBackground({ records: { 'site:top.test': enabledRecord } });
  await bg.runInstalled();
  await settle();
  const writes = bg.calls.length;
  await bg.runInstalled();
  await settle();
  assert.equal(bg.calls.length, writes, 'no extra scripting call on an identical second pass');
  assert.equal(bg.registered.size, 2);
});

test('invariants: no static content_scripts, no new permission or transport, worklet URL contract intact', () => {
  assert.equal(MANIFEST.content_scripts, undefined, 'registration stays dynamic');
  assert.deepEqual([...MANIFEST.permissions].sort(), ['scripting', 'storage'], 'no new permission');
  assert.deepEqual(MANIFEST.web_accessible_resources[0].resources, ['audio/normalizer-worklet.js'], 'worklet-only web resource');
  assert.ok(HOOK.includes('chrome-extension://') && HOOK.includes('/audio/normalizer-worklet.js'), 'the hook still validates its worklet URL');
  assert.ok(BG.includes("case 'INJECT_PAGE_HOOK'"), 'the sender-frame path stays in place');
  assert.equal(shared.getSiteKey('www.top.test'), 'top.test', 'www still collapses only');
  assert.notEqual(shared.getSiteKey('alice.github.io'), shared.getSiteKey('bob.github.io'), 'sibling isolation preserved');
});

function seedDescriptors(bg, { isolated = {}, main = {} } = {}) {
  const common = {
    matches: ['*://top.test/*', '*://www.top.test/*'],
    excludeMatches: [],
    runAt: 'document_start',
    allFrames: true,
    matchOriginAsFallback: true,
  };
  bg.registered.set('tab-normalizer-content-script', {
    ...common, id: 'tab-normalizer-content-script', js: ['shared.js', 'content-script.js'],
    world: 'ISOLATED', persistAcrossSessions: true, ...isolated,
  });
  bg.registered.set('tab-normalizer-page-hook', {
    ...common, id: 'tab-normalizer-page-hook', js: ['page-hook.js'],
    world: 'MAIN', persistAcrossSessions: true, ...main,
  });
}

test('R2: a stale world alone forces a rewrite, even with persistence correct', async () => {
  const bg = loadBackground({ records: { 'site:top.test': enabledRecord } });
  // Chrome omits the default world; for the MAIN descriptor that is a real
  // mismatch, not equality. Persistence is already correct in both.
  seedDescriptors(bg, { main: { world: undefined } });
  await bg.runInstalled();
  await settle();
  const update = bg.regCalls.find((c) => c.kind === 'update');
  assert.ok(update, 'the MAIN descriptor is rewritten on world alone');
  assert.deepEqual(update.scripts.map((s) => s.id), ['tab-normalizer-page-hook']);
  assert.equal(bg.registered.get('tab-normalizer-page-hook').world, 'MAIN');
  assert.equal(bg.regCalls.filter((c) => c.kind === 'register').length, 0, 'no re-registration needed');
});

test('R2: stale persistence alone forces a rewrite, even with worlds correct', async () => {
  const bg = loadBackground({ records: { 'site:top.test': enabledRecord } });
  seedDescriptors(bg, {
    isolated: { persistAcrossSessions: false },
    main: { persistAcrossSessions: false },
  });
  await bg.runInstalled();
  await settle();
  const update = bg.regCalls.find((c) => c.kind === 'update');
  assert.ok(update, 'both descriptors are rewritten on persistence alone');
  assert.deepEqual(update.scripts.map((s) => s.id).sort(), ['tab-normalizer-content-script', 'tab-normalizer-page-hook']);
  assert.ok([...bg.registered.values()].every((d) => d.persistAcrossSessions === true), 'persistence is restored on both');
});

test('R2: omitted Chrome defaults are accepted without a redundant rewrite', async () => {
  const bg = loadBackground({ records: { 'site:top.test': enabledRecord } });
  seedDescriptors(bg, { isolated: { world: undefined, persistAcrossSessions: undefined } });
  await bg.runInstalled();
  await settle();
  assert.equal(bg.regCalls.filter((c) => c.kind === 'update').length, 0, 'no update for omitted ISOLATED/true defaults');
  assert.equal(bg.regCalls.filter((c) => c.kind === 'register').length, 0, 'no re-registration');
  assert.equal(bg.registered.size, 2, 'both descriptors stay registered');
  assert.equal(bg.registered.get('tab-normalizer-page-hook').world, 'MAIN', 'the MAIN descriptor is untouched');
});

test('R2: an omitted matchOriginAsFallback normalizes to the Chrome false default', async () => {
  const bg = loadBackground({ records: { 'site:top.test': enabledRecord } });
  // Chrome omits the false default in getRegisteredContentScripts. An omitted
  // value must not be mistaken for the wanted true value.
  seedDescriptors(bg, {
    isolated: { matchOriginAsFallback: undefined },
    main: { matchOriginAsFallback: undefined },
  });
  await bg.runInstalled();
  await settle();
  const update = bg.regCalls.find((c) => c.kind === 'update');
  assert.ok(update, 'both descriptors are rewritten on the omitted fallback alone');
  assert.deepEqual(
    update.scripts.map((s) => s.id).sort(),
    ['tab-normalizer-content-script', 'tab-normalizer-page-hook'],
    'both descriptors are rewritten',
  );
  assert.ok(
    [...bg.registered.values()].every((d) => d.matchOriginAsFallback === true),
    'the wanted true value is restored on both',
  );
  assert.equal(bg.regCalls.filter((c) => c.kind === 'register').length, 0, 'no re-registration needed');

  // The same normalization on the wanted side must not churn when both sides
  // agree on the default: omission compares equal to an explicit false.
  const base = {
    js: [], matches: [], excludeMatches: [], runAt: 'document_start',
    allFrames: true, world: 'ISOLATED', persistAcrossSessions: true,
  };
  const omitted = { ...base };
  assert.equal(
    bg.matchesDerivation(omitted, { ...base, matchOriginAsFallback: false }),
    true,
    'an omitted current value equals the false default',
  );
  assert.equal(
    bg.matchesDerivation({ ...base, matchOriginAsFallback: false }, { ...base }),
    true,
    'an omitted wanted value equals the false default',
  );
  assert.equal(
    bg.matchesDerivation(omitted, { ...base }),
    true,
    'omission on both sides does not churn',
  );
});