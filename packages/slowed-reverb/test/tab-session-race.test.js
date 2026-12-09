'use strict';

/* global require, __dirname, setImmediate */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));
const settle = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function waitFor(predicate, label) {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(predicate(), label);
}

/** Session storage whose reads snapshot at call time, then hold behind a one-shot gate. */
function makeSessionStore(sessionData) {
  let gate = null;
  let getCalls = 0;
  const gatedCalls = new Map();
  return {
    get calls() { return getCalls; },
    async get(keys) {
      getCalls += 1;
      const snapshot = {};
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
        for (const [key, fallback] of Object.entries(keys)) {
          snapshot[key] = key in sessionData ? clone(sessionData[key]) : clone(fallback);
        }
      } else if (typeof keys === 'string') {
        snapshot[keys] = clone(sessionData[keys]);
      }
      if (gate) {
        const pending = gate;
        gate = null;
        await pending.promise;
      }
      const gatedCall = gatedCalls.get(getCalls);
      if (gatedCall) {
        gatedCalls.delete(getCalls);
        await gatedCall.promise;
      }
      return snapshot;
    },
    async set(items) {
      Object.assign(sessionData, clone(items));
    },
    gateNextGet() {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      gate = { promise, release };
      return release;
    },
    gateGetAt(callNumber) {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      gatedCalls.set(callNumber, { promise, release });
      return release;
    },
  };
}

function loadWorker(sessionData, opts = {}) {
  let tabUrl = opts.tabUrl || 'https://music.youtube.com/watch?v=abc';
  const session = makeSessionStore(sessionData);
  const localData = opts.localData ? clone(opts.localData) : {};
  let localCalls = 0;
  let toggleGetCalls = 0;
  const localGates = new Map();
  const listeners = [];
  const storageChangedListeners = [];
  const replacedListeners = [];
  const removedListeners = [];
  const startupListeners = [];
  const sentMessages = [];
  const sandbox = {
    console,
    URL,
    TextEncoder,
    crypto: nodeCrypto.webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => { throw new TypeError('Failed to fetch'); },
    chrome: {
      storage: {
        local: {
          async get(keys) {
            localCalls += 1;
            if (keys === 'siteToggles' || (keys && typeof keys === 'object' && 'siteToggles' in keys)) toggleGetCalls += 1;
            const snapshot = {};
            if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
              for (const [key, fallback] of Object.entries(keys)) {
                snapshot[key] = key in localData ? clone(localData[key]) : clone(fallback);
              }
            } else {
              snapshot[keys] = clone(localData[keys]);
            }
            const gate = localGates.get(localCalls);
            if (gate) {
              localGates.delete(localCalls);
              await gate.promise;
            }
            return snapshot;
          },
          async set(items) { Object.assign(localData, clone(items)); },
        },
        session: { get: (keys) => session.get(keys), set: (items) => session.set(items) },
        onChanged: { addListener: (fn) => storageChangedListeners.push(fn) },
      },
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
        onStartup: { addListener: (fn) => startupListeners.push(fn) },
        onInstalled: { addListener: () => {} },
        getURL: (name) => name,
      },
      tabs: {
        query: async (_query, cb) => {
          const tabs = (opts.liveTabs || []).map((tab) => (
            tab && typeof tab === 'object' ? tab : { id: tab, url: 'https://music.youtube.com/watch?v=abc' }
          ));
          if (typeof cb === 'function') cb(tabs);
          return tabs;
        },
        get: async (id) => ({ id, url: tabUrl }),
        sendMessage: async (tabId, message) => { sentMessages.push({ tabId, message: clone(message) }); return { ok: true }; },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: (fn) => removedListeners.push(fn) },
        onReplaced: { addListener: (fn) => replacedListeners.push(fn) },
      },
      scripting: { executeScript: async () => [] },
    },
  };
  sandbox.self = sandbox;
  sandbox.importScripts = (...files) => {
    for (const file of files) vm.runInContext(readSource(file), sandbox, { filename: file });
  };
  vm.createContext(sandbox);
  vm.runInContext(readSource('background.js'), sandbox, { filename: 'background.js' });
  return {
    session,
    sentMessages,
    setTabUrl(url) { tabUrl = url; },
    localCalls: () => localCalls,
    toggleCalls: () => toggleGetCalls,
    sandbox,
    fireStorageChanged(changes, area) {
      if (area === 'local' && changes) {
        for (const [key, change] of Object.entries(changes)) {
          if (change && change.newValue === undefined) delete localData[key];
          else if (change) localData[key] = clone(change.newValue);
        }
      }
      for (const fn of storageChangedListeners) fn(changes, area);
    },
    gateLocalAt(callNumber) {
      let releaseGate;
      const promise = new Promise((resolve) => { releaseGate = resolve; });
      localGates.set(callNumber, { promise, release: releaseGate });
      return releaseGate;
    },
    fireStartup() {
      for (const fn of startupListeners) fn();
    },
    fireReplaced(addedTabId, removedTabId) {
      for (const fn of replacedListeners) fn(addedTabId, removedTabId);
    },
    fireRemoved(tabId) {
      for (const fn of removedListeners) fn(tabId);
    },
    send(message, sender = {}) {
      return new Promise((resolve) => {
        const returns = listeners[0](message, sender, resolve);
        if (returns !== true) resolve(undefined);
      });
    },
  };
}

test('MAJOR1: a queued newer set waits for a gated tab-session read and still wins', async () => {
  const sessionData = {
    tabSessionById: { '1': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);
  const release = worker.session.gateNextGet();

  const pending = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  while (worker.session.calls < 1) await new Promise((resolve) => setImmediate(resolve));

  let newerSettled = false;
  const newer = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 1, settings: { slow: 0.9 } }).then((reply) => {
    newerSettled = true;
    return reply;
  });
  await settle();
  assert.equal(newerSettled, false, 'the newer set waits for the in-flight read instead of racing it');

  release();
  const state = await pending;
  assert.equal(state.settings.slow, 0.7, 'the read returns the state it was queued for');
  const newerReply = await newer;
  assert.equal(newerReply.ok, true, 'the newer set is accepted after the read');

  worker.fireReplaced(99, 98);
  await settle();
  assert.equal(sessionData.tabSessionById['1'].slow, 0.9, 'the next union persist stores the newer session, not the stale read');
});

test('minor1: a tab removed during a gated hydration read is not resurrected', async () => {
  const sessionData = {
    tabSessionById: { '1': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);
  const release = worker.session.gateNextGet();

  const pending = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  while (worker.session.calls < 1) await new Promise((resolve) => setImmediate(resolve));

  worker.fireRemoved(1);
  await settle();
  release();

  const state = await pending;
  assert.equal(state.settings.slow, 0.7, 'the queued read completes against the state it was queued for');
  const afterRemoval = await worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  assert.equal(afterRemoval.settings.slow, 1, 'the tombstoned tab hydrates to defaults, not the deleted session');
  assert.equal(sessionData.tabSessionById['1'], undefined, 'the deleted session stays pruned from storage');
});

test('MAJOR1: onReplaced migrates a storage-only session for the removed tab to the added tab', async () => {
  const sessionData = {
    tabSessionById: {
      '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false },
      '8': { slow: 0.5, reverbIntensity: 0.1, volume: null, lockPitch: false },
    },
  };
  const worker = loadWorker(sessionData);
  worker.fireReplaced(9, 7);
  await settle();

  assert.equal(sessionData.tabSessionById['9'] && sessionData.tabSessionById['9'].slow, 0.66, 'the added tab holds the removed tab stored session');
  assert.equal(sessionData.tabSessionById['7'], undefined, 'the replaced persisted session is pruned');
  assert.equal(sessionData.tabSessionById['8'].slow, 0.5, 'other stored sessions survive');

  const state = await worker.send({ type: 'GET_POPUP_STATE', tabId: 9 });
  assert.equal(state.settings.slow, 0.66, 'a fresh-worker read of the added tab returns the migrated session');

  const restarted = loadWorker(sessionData);
  const reply = await restarted.send({ type: 'SET_SITE_SETTINGS', tabId: 2, settings: { slow: 0.9 } });
  assert.equal(reply.ok, true);
  assert.equal(sessionData.tabSessionById['7'], undefined, 'after restart the union persist still excludes the removed tab');
  assert.equal(sessionData.tabSessionById['9'].slow, 0.66, 'after restart the migrated session survives');
  assert.equal(sessionData.tabSessionById['8'].slow, 0.5, 'after restart other stored sessions survive');
  assert.equal(sessionData.tabSessionById['2'].slow, 0.9, 'after restart the new session persists');
});

test('MINOR1: startup persist prunes stale tombstones, retains live-tab tombstones, and caps at 100', async () => {
  const deleted = [999, ...Array.from({ length: 120 }, (_unused, index) => index + 1)];
  const sessionData = {
    tabSessionById: {
      '999': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false },
      '5': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false },
    },
    tabSessionDeletedIds: deleted.slice(),
  };
  const liveTabs = Array.from({ length: 120 }, (_unused, index) => index + 1);
  const worker = loadWorker(sessionData, { liveTabs });
  worker.fireStartup();
  await settle(20);

  const retained = sessionData.tabSessionDeletedIds || [];
  assert.equal(sessionData.tabSessionById['999'], undefined, 'a tombstoned stored session is pruned before its tombstone is dropped');
  assert.ok(!retained.includes(999), 'a stale tombstone not in the live tab list is pruned; got ' + JSON.stringify(retained.slice(0, 5)) + '...');
  assert.ok(retained.includes(120), 'a live-tab tombstone is retained');
  assert.equal(retained.length, 100, 'retained tombstones are capped at the most recent 100');
  assert.ok(retained.includes(21) && !retained.includes(20), 'the cap keeps the most recent ids');
});

test('MAJOR3: a settings change queued behind a gated resolve is delivered last and never shadowed', async () => {
  const localData = {
    siteSettings: { 'music.youtube.com': { slow: 0.8, reverbIntensity: 0.5, volume: null, lockPitch: false } },
  };
  const sessionData = {};
  const worker = loadWorker(sessionData, { localData });
  const release = worker.gateLocalAt(2);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  while (worker.localCalls() < 2) await new Promise((resolve) => setImmediate(resolve));

  const newer = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 1, siteKey: 'music.youtube.com', settings: { slow: 0.9 } });
  await settle();

  release();
  await pending;
  const newerReply = await newer;
  assert.equal(newerReply.ok, true, 'the queued newer set is accepted');
  await settle();

  const payloads = worker.sentMessages.filter((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a tab-state payload was pushed');
  assert.equal(payloads.at(-1).message.settings.slow, 0.9, 'the final pushed payload carries the newer settings');
  const sequences = payloads.map((entry) => entry.message.buildSequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b), 'pushed build sequences never go backwards');
});
test('MAJOR1: onReplaced does not overwrite a newer concurrent set for the added tab', async () => {
  const sessionData = {
    tabSessionById: {
      '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false },
    },
  };
  const worker = loadWorker(sessionData);
  const release = worker.session.gateGetAt(1);

  worker.fireReplaced(9, 7);
  while (worker.session.calls < 1) await new Promise((resolve) => setImmediate(resolve));

  const newer = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 9, settings: { slow: 0.9 } });

  release();
  const newerReply = await newer;
  assert.equal(newerReply.ok, true, 'the newer set for the added tab is accepted after the migration snapshot');
  await settle(20);

  assert.equal(sessionData.tabSessionById['9'] && sessionData.tabSessionById['9'].slow, 0.9, 'the added tab holds the newer session, never the stale migrated snapshot');
  assert.equal(sessionData.tabSessionById['7'], undefined, 'the removed tab session is pruned');

  const state = await worker.send({ type: 'GET_POPUP_STATE', tabId: 9 });
  assert.equal(state.settings.slow, 0.9, 'a fresh read of the added tab returns the newer session');
});

test('MAJOR2a: a hydration queued behind a clear observes the tombstone', async () => {
  const sessionData = {
    tabSessionById: { '1': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);
  const releaseClearRead = worker.session.gateGetAt(1);

  worker.fireRemoved(1);
  while (worker.session.calls < 1) await new Promise((resolve) => setImmediate(resolve));

  const hydrated = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  await settle();
  releaseClearRead();

  const state = await hydrated;
  assert.equal(state.settings.slow, 1, 'a tombstoned tab hydrates to defaults, not the deleted session');
  assert.equal(sessionData.tabSessionById['1'], undefined, 'the union persist prunes the cleared row from storage');
});

test('MAJOR2b: a removal racing another tab persist does not resurrect the deleted row', async () => {
  const sessionData = {
    tabSessionById: { '1': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);

  const pendingSet = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, settings: { slow: 0.75 } });
  worker.fireRemoved(1);
  const hydrated = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });

  const [setReply, state] = await Promise.all([pendingSet, hydrated]);
  assert.equal(setReply.ok, true, 'the other-tab set completes');
  assert.equal(state.settings.slow, 1, 'the removed tab reads defaults');
  await settle(20);

  assert.equal(sessionData.tabSessionById['1'], undefined, 'the union persist does not resurrect the deleted row');
  assert.equal(sessionData.tabSessionById['2'] && sessionData.tabSessionById['2'].slow, 0.75, 'the other tab session survives the union persist');
});

test('minor1: a stored-settings change during build is never pushed stale to another tab', async () => {
  const localData = {
    siteSettings: { 'music.youtube.com': { slow: 0.8, reverbIntensity: 0.5, volume: null, lockPitch: false } },
  };
  const sessionData = {};
  const worker = loadWorker(sessionData, { localData });
  const release = worker.gateLocalAt(2);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  while (worker.localCalls() < 2) await new Promise((resolve) => setImmediate(resolve));

  const newer = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, siteKey: 'music.youtube.com', settings: { slow: 0.9 } });
  assert.equal(newer.ok, true, 'precondition: the concurrent stored-settings change is accepted');

  release();
  await pending;
  await settle(20);

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a tab-state payload was pushed to tab 1');
  assert.ok(
    payloads.every((entry) => entry.message.settings.slow !== 0.8),
    'the stale payload is never sent to tab 1; got ' + JSON.stringify(payloads.map((entry) => entry.message.settings))
  );
  assert.equal(payloads.at(-1).message.settings.slow, 0.9, 'the final payload to tab 1 carries the newest stored settings');
});

test('MAJOR (bypass): a bypass flip queued behind a gated build is delivered last', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': false } } });
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  while (worker.localCalls() < 1) await new Promise((resolve) => setImmediate(resolve));

  const newer = worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: false });
  await settle();

  release();
  await pending;
  const newerReply = await newer;
  assert.equal(newerReply.ok, true, 'the queued bypass flip is accepted');
  assert.equal(newerReply.bypass, false, 'the flip resolves to bypass off');
  await settle(20);

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a tab-state payload was pushed');
  assert.equal(payloads.at(-1).message.bypass, false, 'the final pushed payload carries the new bypass value');
  const sequences = payloads.map((entry) => entry.message.buildSequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b), 'pushed build sequences never go backwards');
});

test('minor1 (onReplaced): the removed tab is tombstoned and the added tab receives the migrated session', async () => {
  const sessionData = {
    tabSessionById: {
      '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false },
    },
  };
  const worker = loadWorker(sessionData);
  worker.fireReplaced(9, 7);
  await settle(20);

  assert.equal(sessionData.tabSessionById['7'], undefined, 'the removed tab session is pruned after migration');
  assert.equal(sessionData.tabSessionById['9'] && sessionData.tabSessionById['9'].slow, 0.66, 'the added tab receives the migrated session');
  const added = await worker.send({ type: 'GET_POPUP_STATE', tabId: 9 });
  assert.equal(added.settings.slow, 0.66, 'a fresh read of the added tab returns the migrated session');
  const removed = await worker.send({ type: 'GET_POPUP_STATE', tabId: 7 });
  assert.equal(removed.settings.slow, 1, 'the removed tab stays tombstoned after migration');
});

test('MAJOR1 (correction): bypass flips across gated builds never strand the tab terminally stale', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const release1 = worker.gateLocalAt(1);
  const release2 = worker.gateLocalAt(3);
  const release3 = worker.gateLocalAt(5);
  const release4 = worker.gateLocalAt(7);
  const flip = (from, to) => worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': from }, newValue: { 'music.youtube.com': to } } },
    'local',
  );

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: first gated build read reached');
  flip(true, false);
  release1();
  await waitFor(() => worker.localCalls() >= 3, 'precondition: second gated build read reached');
  flip(false, true);
  release2();
  await waitFor(() => worker.localCalls() >= 5, 'precondition: third gated build read reached');
  flip(true, false);
  release3();
  await waitFor(() => worker.localCalls() >= 7, 'precondition: queued correction build read reached without any unrelated event');
  flip(false, true);
  release4();

  const reply = await pending;
  assert.equal(reply.ok, true, 'an exhausted build is corrected, never terminally stale; got ' + JSON.stringify(reply));
  await settle(20);

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a corrected payload was pushed');
  assert.equal(payloads.at(-1).message.bypass, false, 'the final delivered payload equals the newest bypass state');
});

test('minor1 (scoped bypass): an unrelated-site toggle flip does not rebuild the victim tab', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true, 'other.example': true } } });
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: victim build read reached');
  const toggleReadsAtGate = worker.toggleCalls();

  worker.fireStorageChanged(
    {
      siteToggles: {
        oldValue: { 'music.youtube.com': true, 'other.example': true },
        newValue: { 'music.youtube.com': true, 'other.example': false },
      },
    },
    'local',
  );
  release();
  const reply = await pending;
  assert.equal(reply.ok, true, 'precondition: the victim push completes');
  await settle(20);

  assert.equal(worker.toggleCalls(), toggleReadsAtGate, 'the unrelated-site flip caused no rebuild of the victim tab');
  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloads.length, 1, 'exactly one victim payload was sent');
  assert.equal(payloads[0].message.bypass, false, 'the victim payload carries its own bypass state');
});

test('minor1 (unified site stamp): a SET_TAB_BYPASS flip bumps the tab version and the one site version once; the storage echo re-stamps the site only', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const tabVersion = () => vm.runInContext('getTabStateVersion(1)', worker.sandbox);
  const siteVersion = () => vm.runInContext("getSiteStateVersion('music.youtube.com')", worker.sandbox);

  const tabBefore = tabVersion();
  const siteBefore = siteVersion();
  const reply = await worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  assert.equal(reply.ok, true, 'precondition: the flip is accepted');
  assert.notEqual(tabVersion(), tabBefore, 'the writer bumped the tab version');
  assert.equal(siteVersion(), siteBefore + 1, 'the writer bumped the one site version once');
  const tabAfterWriter = tabVersion();
  const siteAfterWriter = siteVersion();

  worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': true }, newValue: { 'music.youtube.com': false } } },
    'local',
  );
  await settle(10);

  assert.equal(tabVersion(), tabAfterWriter, 'the storage echo does not bump the tab version');
  assert.equal(siteVersion(), siteAfterWriter + 1, 'the echo re-stamps the site version at ingestion; bounded send-time validation absorbs the extra bump and the pushed state is unchanged');
});

test('minor2 (runtime state): a bypass flip during a gated runtime-state build returns the newest bypass', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 }, { tab: { id: 1 } });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: gated runtime-state build read reached');

  worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': true }, newValue: { 'music.youtube.com': false } } },
    'local',
  );
  release();

  const state = await pending;
  assert.equal(state.bypass, true, 'the runtime-state response carries the newest bypass, not the gated snapshot');
});

test('minor3 (removed key): removing a siteToggles key pushes the default bypass to its tabs', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': false } }, liveTabs: [1] });
  await settle(10);
  worker.sentMessages.length = 0;

  worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': false }, newValue: {} } },
    'local',
  );
  await waitFor(
    () => worker.sentMessages.some((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE'),
    'the affected tab receives a bypass push after key removal without navigation',
  );

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloads.at(-1).message.bypass, false, 'key removal pushes the default bypass state');
});

test('MAJOR1 (runtime-state exhaustion): flips across every gated runtime build never return a stale payload and converge to newest', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const release1 = worker.gateLocalAt(1);
  const release2 = worker.gateLocalAt(3);
  const release3 = worker.gateLocalAt(5);
  const release4 = worker.gateLocalAt(7);
  const flip = (from, to) => worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': from }, newValue: { 'music.youtube.com': to } } },
    'local',
  );

  const pending = worker.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 }, { tab: { id: 1 } });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: first gated runtime build read reached');
  flip(true, false);
  release1();
  await waitFor(() => worker.localCalls() >= 3, 'precondition: second gated runtime build read reached');
  flip(false, true);
  release2();
  await waitFor(() => worker.localCalls() >= 5, 'precondition: third gated runtime build read reached');
  flip(true, false);
  release3();

  const state = await pending;
  assert.equal(state.ok, false, 'an exhausted runtime build returns no applicable stale payload; got ' + JSON.stringify(state));
  assert.equal(state.bypass, undefined, 'the exhausted response carries no stale bypass; got ' + JSON.stringify(state));

  await waitFor(() => worker.localCalls() >= 7, 'precondition: queued correction build read reached without any unrelated event');
  flip(false, true);
  release4();
  await settle(20);

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a corrected payload was pushed');
  assert.equal(payloads.at(-1).message.bypass, false, 'the converged apply carries the newest bypass state');
});

test('MAJOR2 (siteKey): navigation between the two tab fetches rebuilds for the new site and never sends a mixed payload', async () => {
  const worker = loadWorker({}, {
    localData: {
      siteToggles: { 'music.youtube.com': false, 'other.example': true },
    },
  });
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: first-fetch bypass read gated for the old site');

  worker.setTabUrl('https://other.example/watch?v=abc');
  release();
  await pending;
  await settle(20);

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a tab-state payload was pushed');
  assert.ok(
    payloads.every((entry) => !(entry.message.bypass === true && entry.message.settings.slow === 1)),
    'old-site bypass is never mixed with new-site settings; got ' + JSON.stringify(payloads.map((entry) => entry.message))
  );
  assert.equal(payloads.at(-1).message.bypass, false, 'the final payload carries the new site bypass');
  assert.equal(payloads.at(-1).message.settings.slow, 1, 'the final payload carries the new site settings');
});

test('minor2 (correction coalesce): an exhaustion during a running correction queues exactly one follow-up and sends nothing concurrently', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const release = worker.gateLocalAt(1);

  const correctionA = vm.runInContext('schedulePushCorrection(1)', worker.sandbox);
  await waitFor(() => worker.localCalls() >= 1, 'precondition: correction A build read reached');

  worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': true }, newValue: { 'music.youtube.com': false } } },
    'local',
  );
  const correctionB = vm.runInContext('schedulePushCorrection(1)', worker.sandbox);
  await new Promise((resolve) => setTimeout(resolve, 25));
  await settle(20);

  const payloadsDuring = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloadsDuring.length, 0, 'no concurrent correction send lands while correction A is gated; got ' + JSON.stringify(payloadsDuring.map((entry) => entry.message)));
  assert.equal(worker.localCalls(), 1, 'exhaustion B does not start a concurrent correction build while A runs');

  release();
  const results = await Promise.all([correctionA, correctionB]);
  assert.ok(results.every((entry) => entry && entry.ok === true), 'both exhaustions settle ok after the follow-up; got ' + JSON.stringify(results));
  await settle(20);

  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloads.length, 2, 'correction A plus exactly one follow-up send; got ' + JSON.stringify(payloads.map((entry) => entry.message)));
  assert.ok(payloads.every((entry) => entry.message.bypass === true), 'every correction payload carries the newest bypass');
  assert.equal(payloads.at(-1).message.bypass, true, 'the final payload carries the newest bypass state');
});

test('MAJOR2 (popup state): navigation between popup fetches returns the newest-site payload, never a mixed one', async () => {
  const worker = loadWorker({}, {
    localData: {
      siteToggles: { 'music.youtube.com': false, 'other.example': true },
      siteSettings: {
        'music.youtube.com': { slow: 0.8, reverbIntensity: 0.5, volume: null, lockPitch: false },
        'other.example': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false },
      },
    },
  });
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: first popup bypass fetch gated for the old site');

  worker.setTabUrl('https://other.example/watch?v=abc');
  release();

  const state = await pending;
  assert.equal(state.ok, true, 'popup state is a spanned payload; got ' + JSON.stringify(state));
  assert.equal(state.siteKey, 'other.example', 'popup payload carries the newest site, not the first-fetch site');
  assert.equal(state.bypass, false, 'popup bypass comes from the newest site toggle');
  assert.equal(state.settings.slow, 1, 'popup settings are the newest-site defaults, never the old-site bypass paired with them');
});

test('MAJOR2 (popup exhaustion): churn on every popup build returns stale queued with no applicable payload', async () => {
  const worker = loadWorker({}, {
    localData: {
      siteToggles: { 'music.youtube.com': true },
      siteSettings: {
        'music.youtube.com': { slow: 0.8, reverbIntensity: 0.5, volume: null, lockPitch: false },
      },
    },
  });
  const release1 = worker.gateLocalAt(1);
  const release2 = worker.gateLocalAt(3);
  const churnSettings = (from, to) => worker.fireStorageChanged(
    {
      siteSettings: {
        oldValue: { 'music.youtube.com': { slow: from, reverbIntensity: 0.5, volume: null, lockPitch: false } },
        newValue: { 'music.youtube.com': { slow: to, reverbIntensity: 0.5, volume: null, lockPitch: false } },
      },
    },
    'local',
  );

  const pending = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: first popup build fetch gated');
  churnSettings(0.8, 0.81);
  release1();
  await waitFor(() => worker.localCalls() >= 3, 'precondition: rebuilt popup build fetch gated');
  churnSettings(0.81, 0.82);
  release2();

  const state = await pending;
  assert.equal(state.ok, false, 'an exhausted popup build returns no applicable payload; got ' + JSON.stringify(state));
  assert.equal(state.error, 'stale', 'exhausted popup build is stale');
  assert.equal(state.queued, true, 'exhausted popup build queues a correction');
  assert.equal(state.siteKey, undefined, 'stale popup reply carries no mixed siteKey');
  assert.equal(state.settings, undefined, 'stale popup reply carries no mixed settings');
  assert.equal(state.bypass, undefined, 'stale popup reply carries no mixed bypass');

  await waitFor(
    () => worker.sentMessages.some((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE' && typeof entry.message.buildSequence === 'number'),
    'the queued correction converges in the background with a sequenced payload',
  );
});

test('MAJOR3 (scoped settings version): an other-site save does not rebuild a gated victim build', async () => {
  const worker = loadWorker({}, {
    localData: {
      siteSettings: {
        'music.youtube.com': { slow: 0.8, reverbIntensity: 0.5, volume: null, lockPitch: false },
        'other.example': { slow: 0.7, reverbIntensity: 0.4, volume: null, lockPitch: false },
      },
    },
  });
  const musicVersion = () => vm.runInContext("getSiteStateVersion('music.youtube.com')", worker.sandbox);
  const otherVersion = () => vm.runInContext("getSiteStateVersion('other.example')", worker.sandbox);
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: victim build read gated');
  const musicBefore = musicVersion();
  const otherBefore = otherVersion();

  const saved = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, siteKey: 'other.example', settings: { slow: 0.66 } });
  assert.equal(saved.ok, true, 'precondition: the other-site save is accepted');
  assert.equal(musicVersion(), musicBefore, 'an other-site save does not bump the victim site settings version');
  assert.equal(otherVersion(), otherBefore + 1, 'the saved site settings version bumps exactly once');

  const localCallsAfterSave = worker.localCalls();
  release();
  const reply = await pending;
  assert.equal(reply.ok, true, 'precondition: the victim push completes');
  await settle(20);

  assert.equal(worker.localCalls(), localCallsAfterSave + 1, 'the victim build does not rebuild after unrelated-site churn');
  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloads.length, 1, 'exactly one victim payload is sent; got ' + JSON.stringify(payloads.map((entry) => entry.message)));
  assert.equal(payloads[0].message.settings.slow, 0.8, 'the victim payload carries its own site settings');
});

test('MAJOR3 (bounded correction): sustained same-site churn resolves awaiters at the cap and converges in the background', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const releases = [];
  for (let call = 1; call <= 65; call += 2) releases.push({ call, release: worker.gateLocalAt(call) });
  const flip = (from, to) => worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': from }, newValue: { 'music.youtube.com': to } } },
    'local',
  );

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  let enabled = true;
  for (const { call, release } of releases) {
    await waitFor(() => worker.localCalls() >= call, 'precondition: gated build read at local call ' + call + ' reached');
    flip(enabled, !enabled);
    enabled = !enabled;
    release();
  }

  const race = await Promise.race([
    pending.then((reply) => ({ settled: true, reply })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 250)),
  ]);
  assert.ok(race.settled, 'awaiters resolve within the bounded correction attempts under sustained churn');
  assert.equal(race.reply.ok, true, 'capped awaiters resolve with the newest-built payload; got ' + JSON.stringify(race.reply));
  assert.equal(typeof race.reply.buildSequence, 'number', 'capped payload is tagged with its build sequence');

  await waitFor(
    () => worker.sentMessages.some((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE' && entry.message.buildSequence > race.reply.buildSequence),
    'a follow-up correction delivers a newer sequenced payload in the background',
  );
  await settle(20);
  const payloads = worker.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a background correction payload was pushed');
  assert.ok(
    payloads.every((entry) => typeof entry.message.buildSequence === 'number'),
    'every pushed payload carries a build sequence; got ' + JSON.stringify(payloads.map((entry) => entry.message))
  );
  const sequences = payloads.map((entry) => entry.message.buildSequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b), 'pushed build sequences never go backwards');
});

test('MAJOR1 (worker restart epoch): a restarted worker builds sequences above the pre-restart sequence', async () => {
  const worker = loadWorker({});
  let before = null;
  for (let i = 0; i < 5; i += 1) {
    before = await worker.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 });
  }
  assert.equal(typeof before.buildSequence, 'number', 'precondition: pre-restart build carries a sequence');
  const preRestartSequence = before.buildSequence;

  await new Promise((resolve) => setTimeout(resolve, 5));
  const restarted = loadWorker({});
  const after = await restarted.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 });
  assert.equal(typeof after.buildSequence, 'number', 'post-restart build carries a sequence');
  assert.ok(
    after.buildSequence > preRestartSequence,
    'post-restart sequence ' + after.buildSequence + ' exceeds retained pre-restart sequence ' + preRestartSequence + ', so live content never drops it'
  );

  const pushed = await restarted.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  assert.equal(pushed.ok, true, 'precondition: post-restart push succeeds');
  const payloads = restarted.sentMessages.filter((entry) => entry.tabId === 1 && entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: post-restart payload was pushed to the tab');
  assert.ok(
    payloads.every((entry) => entry.message.buildSequence > preRestartSequence),
    'every post-restart pushed sequence exceeds the pre-restart sequence; got ' + JSON.stringify(payloads.map((entry) => entry.message.buildSequence))
  );
});

test('F2 (SET_TAB_BYPASS unsupported push): queues exactly one coalesced correction follow-up', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  vm.runInContext(
    'globalThis.__origSchedulePushCorrection = schedulePushCorrection;'
    + ' globalThis.__correctionCalls = 0;'
    + ' schedulePushCorrection = (tabId) => { globalThis.__correctionCalls += 1; return globalThis.__origSchedulePushCorrection(tabId); };',
    worker.sandbox,
  );
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: bypass write read gated');

  worker.setTabUrl('https://other.example/watch?v=abc');
  release();

  const reply = await pending;
  assert.equal(reply.ok, false, 'an unsupported push returns no applicable payload; got ' + JSON.stringify(reply));
  assert.equal(reply.error, 'stale', 'the unsupported conversion is reported as stale-queued, never a confident payload');
  assert.equal(reply.queued, true, 'the reply admits a correction is queued');
  assert.equal(reply.pushError, 'unsupported', 'the reply names the unsupported push');
  assert.equal(reply.bypass, undefined, 'no stale bypass is presented as current');

  await settle(20);
  const correctionCalls = vm.runInContext('globalThis.__correctionCalls', worker.sandbox);
  assert.equal(correctionCalls, 1, 'exactly one coalesced correction follow-up is queued for the unsupported push');
});
