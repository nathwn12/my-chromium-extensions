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
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (rounds = 20) => {
  for (let i = 0; i < rounds; i += 1) await tick();
};

async function waitFor(predicate, label) {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(predicate(), label);
}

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
  const localGates = new Map();
  const listeners = [];
  const storageChangedListeners = [];
  const replacedListeners = [];
  const removedListeners = [];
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
        onStartup: { addListener: () => {} },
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
    sandbox,
    setTabUrl(url) { tabUrl = url; },
    localCalls: () => localCalls,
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
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      localGates.set(callNumber, { promise, release });
      return release;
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

test('queue: one operation runs per tab and later operations wait their turn', async () => {
  const sessionData = {};
  const worker = loadWorker(sessionData);
  const release = worker.session.gateNextGet();

  const first = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 1, settings: { slow: 0.8 } });
  while (worker.session.calls < 1) await tick();

  const second = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 1, settings: { slow: 1.2 } });
  await settle();
  assert.equal(worker.session.calls, 1, 'the second operation did not start while the first was gated');

  release();
  const [firstReply, secondReply] = await Promise.all([first, second]);
  assert.equal(firstReply.settings.slow, 0.8);
  assert.equal(secondReply.settings.slow, 1.2);
  assert.equal(sessionData.tabSessionById['1'].slow, 1.2, 'the last submitted operation owns the final state');
});

test('queue: a gated tab does not block another tab', async () => {
  const sessionData = {};
  const worker = loadWorker(sessionData);
  const release = worker.gateLocalAt(1);

  const gated = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: tab 1 build read gated');

  const other = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, settings: { slow: 0.9 } });
  assert.equal(other.ok, true);
  assert.equal(sessionData.tabSessionById['2'].slow, 0.9, 'tab 2 finished while tab 1 was gated');

  release();
  await gated;
});

test('queue: a late hydration read cannot clobber a later write', async () => {
  const sessionData = {
    tabSessionById: { '1': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);
  const release = worker.session.gateNextGet();

  const read = worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  while (worker.session.calls < 1) await tick();

  const write = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 1, settings: { slow: 0.9 } });
  await settle();
  release();
  await read;
  const writeReply = await write;
  assert.equal(writeReply.ok, true);

  const state = await worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  assert.equal(state.settings.slow, 0.9, 'the queued write wins over the read that resumed late');
  assert.equal(sessionData.tabSessionById['1'].slow, 0.9, 'persisted state carries the queued write');
});

test('queue: a change during a gated build is never sent stale', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const release = worker.gateLocalAt(1);

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  await waitFor(() => worker.localCalls() >= 1, 'precondition: build read gated');

  worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': true }, newValue: { 'music.youtube.com': false } } },
    'local',
  );
  release();
  await pending;
  await settle();

  const payloads = worker.sentMessages.filter((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a tab-state payload was pushed');
  assert.ok(
    payloads.every((entry) => entry.message.bypass === true),
    'no pre-change bypass payload was sent; got ' + JSON.stringify(payloads.map((entry) => entry.message.bypass)),
  );
  assert.equal(payloads.at(-1).message.bypass, true, 'the final payload carries the new bypass');
});

test('queue: an exhausted build converges through a queued follow-up with no further event', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const releases = [];
  for (let call = 1; call <= 7; call += 2) releases.push({ call, release: worker.gateLocalAt(call) });
  let enabled = true;
  const flip = () => {
    worker.fireStorageChanged(
      { siteToggles: { oldValue: { 'music.youtube.com': enabled }, newValue: { 'music.youtube.com': !enabled } } },
      'local',
    );
    enabled = !enabled;
  };

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  for (const { call, release } of releases) {
    await waitFor(() => worker.localCalls() >= call, 'precondition: gated build read at call ' + call + ' reached');
    flip();
    release();
  }

  const reply = await pending;
  assert.equal(reply.ok, true, 'the exhausted request still answers; got ' + JSON.stringify(reply));
  assert.equal(reply.queued, true, 'the exhausted request admits that a follow-up is queued');

  await waitFor(
    () => worker.sentMessages.some((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE' && entry.message.bypass === false),
    'the queued follow-up delivers the newest state without another external event',
  );
  await settle();
  const payloads = worker.sentMessages.filter((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloads.at(-1).message.bypass, false, 'the last delivered payload matches the last change');
});

test('queue: a request under sustained churn always settles', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const releases = [];
  for (let call = 1; call <= 5; call += 2) releases.push({ call, release: worker.gateLocalAt(call) });
  let enabled = true;

  const pending = worker.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  for (const { call, release } of releases) {
    await waitFor(() => worker.localCalls() >= call, 'precondition: gated build read at call ' + call + ' reached');
    worker.fireStorageChanged(
      { siteToggles: { oldValue: { 'music.youtube.com': enabled }, newValue: { 'music.youtube.com': !enabled } } },
      'local',
    );
    enabled = !enabled;
    release();
  }

  const race = await Promise.race([
    pending.then((reply) => ({ settled: true, reply })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 2000)),
  ]);
  assert.ok(race.settled, 'the waiter settled instead of hanging');
  assert.equal(race.reply.ok, true, 'the settled reply is an answer, not a stale terminal; got ' + JSON.stringify(race.reply));
});

test('queue: pushed sequences stay monotonic across a worker restart', async () => {
  const sessionData = {};
  const first = loadWorker(sessionData);
  const before = await first.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  assert.equal(before.ok, true, 'precondition: the first worker pushed');
  const firstSequence = first.sentMessages
    .filter((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE')
    .at(-1).message.buildSequence;
  assert.equal(typeof firstSequence, 'number');

  const restarted = loadWorker(sessionData);
  const after = await restarted.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  assert.equal(after.ok, true, 'precondition: the restarted worker pushed');
  const restartedSequences = restarted.sentMessages
    .filter((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE')
    .map((entry) => entry.message.buildSequence);
  assert.ok(restartedSequences.length >= 1);
  assert.ok(
    restartedSequences.every((sequence) => sequence > firstSequence),
    'every post-restart sequence exceeds the retained pre-restart sequence; got ' + JSON.stringify(restartedSequences),
  );
});

test('queue: a siteSettings storage change reaches matching tabs as a queued APPLY_TAB_STATE built from storage', async () => {
  const before = { slow: 0.8, reverbIntensity: 0.5, volume: null, lockPitch: false };
  const after = { slow: 0.9, reverbIntensity: 0.2, volume: 40, lockPitch: true };
  const worker = loadWorker({}, { localData: { siteSettings: { 'music.youtube.com': before } }, liveTabs: [1] });
  await settle();
  worker.sentMessages.length = 0;

  worker.fireStorageChanged(
    { siteSettings: { oldValue: { 'music.youtube.com': before }, newValue: { 'music.youtube.com': after } } },
    'local',
  );
  await waitFor(
    () => worker.sentMessages.some((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE'),
    'the matching tab receives a queued tab-state push',
  );
  const payloads = worker.sentMessages.filter((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE');
  assert.equal(payloads.at(-1).message.settings.slow, 0.9, 'the push carries the newest stored settings');
  assert.equal(
    worker.sentMessages.some((entry) => entry.message && entry.message.type === 'APPLY_LIVE_SETTINGS'),
    false,
    'the background builds one payload shape through the queue instead of a direct live-settings send',
  );
});

test('queue: a siteToggles storage change reaches matching tabs as a queued APPLY_TAB_STATE, not a direct toggle send', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } }, liveTabs: [1] });
  await settle();
  worker.sentMessages.length = 0;

  worker.fireStorageChanged(
    { siteToggles: { oldValue: { 'music.youtube.com': true }, newValue: { 'music.youtube.com': false } } },
    'local',
  );
  await waitFor(
    () => worker.sentMessages.some((entry) => entry.message && entry.message.type === 'APPLY_TAB_STATE' && entry.message.bypass === true),
    'the matching tab receives a queued tab-state push with the new bypass',
  );
  assert.equal(
    worker.sentMessages.some((entry) => entry.message && entry.message.type === 'TOGGLE_CHANGED'),
    false,
    'the background sends no direct toggle message outside the queue-built payload',
  );
});

test('queue: one unified site version stamps settings writes and bypass writes; the split versions are gone', async () => {
  const worker = loadWorker({}, { localData: { siteToggles: { 'music.youtube.com': true } } });
  const siteVersion = () => vm.runInContext("getSiteStateVersion('music.youtube.com')", worker.sandbox);

  const start = siteVersion();
  const bypassReply = await worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  assert.equal(bypassReply.ok, true, 'precondition: the bypass write is accepted');
  assert.equal(siteVersion(), start + 1, 'a bypass write bumps the one site version once');

  const settingsReply = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 1, siteKey: 'music.youtube.com', settings: { slow: 0.9 } });
  assert.equal(settingsReply.ok, true, 'precondition: the settings write is accepted');
  assert.equal(siteVersion(), start + 2, 'a site settings write bumps the same site version once');

  assert.equal(vm.runInContext('typeof getSiteToggleVersion', worker.sandbox), 'undefined', 'the split toggle version is removed');
  assert.equal(vm.runInContext('typeof getStoredSiteSettingsVersion', worker.sandbox), 'undefined', 'the split settings version is removed');
});

test('queue: onReplaced reserves the added tab queue slot at event time, so a later set waits behind migration', async () => {
  const sessionData = {
    tabSessionById: { '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);
  const release = worker.session.gateGetAt(1);

  worker.fireReplaced(9, 7);
  while (worker.session.calls < 1) await tick();

  let settled = false;
  const newer = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 9, settings: { slow: 0.9 } }).then((reply) => {
    settled = true;
    return reply;
  });
  await settle();
  assert.equal(settled, false, 'the set waits for the migration snapshot instead of racing it and needing a version guard afterwards');

  release();
  const reply = await newer;
  assert.equal(reply.ok, true, 'the queued set is accepted after migration');
  await settle();
  assert.equal(sessionData.tabSessionById['9'].slow, 0.9, 'the later set owns the final added-tab state');
  assert.equal(sessionData.tabSessionById['7'], undefined, 'the removed tab session is pruned');
});

test('F3 (onReplaced queued-before-event set): a set queued before the event survives migration', async () => {
  const sessionData = {
    tabSessionById: { '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false } },
  };
  const worker = loadWorker(sessionData);
  const release = worker.session.gateNextGet();

  const queued = worker.send({ type: 'SET_SITE_SETTINGS', tabId: 9, settings: { slow: 0.9 } });
  while (worker.session.calls < 1) await tick();

  worker.fireReplaced(9, 7);
  await settle();
  release();

  const reply = await queued;
  assert.equal(reply.ok, true, 'precondition: the queued-before-event set is accepted');
  await settle();

  assert.equal(sessionData.tabSessionById['9'].slow, 0.9, 'the queued-before-event set owns the added tab; migration must not clobber it');
  assert.equal(sessionData.tabSessionById['7'], undefined, 'the removed tab session is pruned');

  const state = await worker.send({ type: 'GET_POPUP_STATE', tabId: 9 });
  assert.equal(state.settings.slow, 0.9, 'a fresh read of the added tab returns the queued set value');
});
