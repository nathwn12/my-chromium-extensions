'use strict';

/* global require, __dirname */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Snapshots at call time and holds reads behind deterministic gates. */
function makeStorage(initial = {}, opts = {}) {
  const data = clone(initial);
  let failWrites = opts.failWrites || null;
  let oneShot = null;
  let hold = null;

  return {
    async get(keys) {
      const snapshot = {};
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
        for (const [key, fallback] of Object.entries(keys)) {
          snapshot[key] = key in data ? clone(data[key]) : clone(fallback);
        }
      } else if (typeof keys === 'string') {
        snapshot[keys] = clone(data[keys]);
      }
      const gates = [];
      if (oneShot) {
        gates.push(oneShot.promise);
        oneShot = null;
      }
      if (hold) gates.push(hold.promise);
      for (const gate of gates) await gate;
      return snapshot;
    },
    async set(items) {
      if (failWrites) throw new Error(failWrites);
      Object.assign(data, clone(items));
    },
    gateNextGet() {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      oneShot = { promise, release };
      return release;
    },
    holdReads() {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      hold = { promise, release };
      return () => { hold = null; release(); };
    },
    setFailWrites(message) { failWrites = message; },
    value(key) { return clone(data[key]); },
  };
}

function loadBackground(storage, opts = {}) {
  const sessionData = opts.sessionData || { slowedReverbRehydrated: true };
  const listeners = [];
  let sessionSetFailures = 0;
  const storageChangedListeners = [];
  const sentTabMessages = [];
  const tab = { id: 1, url: 'https://music.youtube.com/watch?v=abc' };
  let tabGetCalls = 0;
  let releaseTabGet = null;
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
          get: (keys) => storage.get(keys),
          set: (items) => storage.set(items),
        },
        session: {
          get: async (keys) => {
            if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
              const out = {};
              for (const [key, fallback] of Object.entries(keys)) {
                out[key] = key in sessionData ? clone(sessionData[key]) : clone(fallback);
              }
              return out;
            }
            if (typeof keys === 'string') return { [keys]: clone(sessionData[keys]) };
            return clone(sessionData);
          },
          set: async (items) => {
            if (sessionSetFailures > 0) { sessionSetFailures -= 1; throw new Error('transient session write failure'); }
            Object.assign(sessionData, clone(items));
          },
        },
        onChanged: { addListener: (fn) => storageChangedListeners.push(fn) },
      },
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
        getURL: (name) => name,
      },
      tabs: {
        query: async (_query, cb) => { if (typeof cb === 'function') cb([tab]); return [tab]; },
        get: async (id) => {
          tabGetCalls += 1;
          if (opts.slowFirstTabGet && tabGetCalls === 1) {
            await new Promise((resolve) => { releaseTabGet = resolve; });
          }
          return id === 1 ? tab : null;
        },
        sendMessage: async (id, message) => { sentTabMessages.push({ id, message }); return { ok: true }; },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onReplaced: { addListener: () => {} },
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

  assert.equal(listeners.length, 1, 'background registered one onMessage listener');

  return {
    failNextSessionSets(count) { sessionSetFailures = count; },
    sentTabMessages,
    fireStorageChanged(changes, area) {
      for (const fn of storageChangedListeners) fn(changes, area);
    },
    releaseTabGet() { if (releaseTabGet) releaseTabGet(); },
    send(message, sender = {}) {
      return new Promise((resolve) => {
        const returns = listeners[0](message, sender, resolve);
        if (returns !== true) resolve(undefined);
      });
    },
  };
}

const setSiteSettings = (slow, siteKey = 'music.youtube.com') => ({
  type: 'SET_SITE_SETTINGS', tabId: 1, siteKey, settings: { slow },
});

test('F1: interleaved same-key writes keep the latest accepted value', async () => {
  const storage = makeStorage();
  const worker = loadBackground(storage);
  const release = storage.gateNextGet();

  const first = worker.send(setSiteSettings(0.8));
  const second = worker.send(setSiteSettings(1.2));
  await Promise.resolve();
  release();
  const [replyFirst, replySecond] = await Promise.all([first, second]);

  assert.equal(replyFirst.ok, true, 'first write reply accepted');
  assert.equal(replySecond.ok, true, 'second write reply accepted');
  assert.equal(replySecond.pushed, true, 'push behavior preserved');
  assert.equal(storage.value('siteSettings')['music.youtube.com'].slow, 1.2,
    'latest accepted write must win after the earlier read resumes');
});

test('F2: concurrent writes to different hosts preserve both keys', async () => {
  const storage = makeStorage();
  const worker = loadBackground(storage);
  const release = storage.holdReads();

  const first = worker.send(setSiteSettings(0.8, 'music.youtube.com'));
  const second = worker.send(setSiteSettings(1.2, 'other.example.com'));
  await Promise.resolve();
  release();
  await Promise.all([first, second]);

  const all = storage.value('siteSettings');
  assert.equal(all['music.youtube.com'].slow, 0.8, 'first host key survives');
  assert.equal(all['other.example.com'].slow, 1.2, 'second host key survives');
});

test('F3: corrupt siteSettings destination refuses the write', async () => {
  const storage = makeStorage({ siteSettings: 'junk' });
  const worker = loadBackground(storage);

  const reply = await worker.send(setSiteSettings(0.77));

  assert.equal(reply.ok, false, 'corrupt container must not claim success');
  assert.equal(storage.value('siteSettings'), 'junk', 'corrupt container stays untouched');
});

test('F3b: corrupt siteToggles destination refuses the write', async () => {
  const storage = makeStorage({ siteToggles: 'junk' });
  const worker = loadBackground(storage);

  const reply = await worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });

  assert.equal(reply.ok, false, 'corrupt container must not claim success');
  assert.equal(storage.value('siteToggles'), 'junk', 'corrupt container stays untouched');
});

test('failed write cannot poison a later serialized write', async () => {
  const storage = makeStorage();
  const worker = loadBackground(storage);

  storage.setFailWrites('disk full');
  const failed = await worker.send(setSiteSettings(0.8));
  assert.equal(failed.ok, false, 'first write reports storage failure');

  storage.setFailWrites(null);
  const recovered = await worker.send(setSiteSettings(1.2));
  assert.equal(recovered.ok, true, 'later write still succeeds');
  assert.equal(storage.value('siteSettings')['music.youtube.com'].slow, 1.2,
    'later write persists its value');
});


const popupState = { type: 'GET_POPUP_STATE', tabId: 1 };

test('rejected bypass write must not surface as active', async () => {
  const storage = makeStorage();
  const worker = loadBackground(storage);
  storage.setFailWrites('disk full');

  const reply = await worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  assert.equal(reply.ok, false, 'write failure is acknowledged');

  const state = await worker.send(popupState);
  assert.equal(state.bypass, false, 'failed bypass must not become active state');
});

test('corrupt bypass container must not surface as active', async () => {
  const storage = makeStorage({ siteToggles: 'junk' });
  const worker = loadBackground(storage);

  const reply = await worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  assert.equal(reply.ok, false, 'corrupt container is acknowledged');

  const state = await worker.send(popupState);
  assert.equal(state.bypass, false, 'refused bypass must not become active state');
});

test('opposite toggles keep request order when tab lookups resolve late', async () => {
  const storage = makeStorage();
  const worker = loadBackground(storage, { slowFirstTabGet: true });

  const first = worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  const second = worker.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: false });
  await Promise.resolve();
  worker.releaseTabGet();
  await Promise.all([first, second]);

  const toggles = storage.value('siteToggles');
  assert.equal(toggles['music.youtube.com'], true, 'later off request persists last');
  const state = await worker.send(popupState);
  assert.equal(state.bypass, false, 'later off request owns the final state');
});

test('session: a siteKey-less patch survives a service-worker restart via storage.session', async () => {
  const sessionData = {};
  const storage1 = makeStorage();
  const worker1 = loadBackground(storage1, { sessionData });
  const reply = await worker1.send({ type: 'SET_SITE_SETTINGS', tabId: 1, settings: { slow: 0.7, reverbIntensity: 0.3 } });
  assert.equal(reply.ok, true);
  assert.equal(reply.settings.slow, 0.7);
  assert.equal(sessionData.tabSessionById['1'].slow, 0.7, 'session settings persisted under the tab id');
  assert.deepEqual((await storage1.get({ siteSettings: {} })).siteSettings, {}, 'siteKey-less patch writes no persistent site settings');

  const storage2 = makeStorage();
  const worker2 = loadBackground(storage2, { sessionData });
  const state = await worker2.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  assert.equal(state.settings.slow, 0.7, 'restarted worker hydrates session settings, not defaults');
  assert.equal(state.settings.reverbIntensity, 0.3);
});

test('session: stored site settings still beat a stale persisted tab session', async () => {
  const sessionData = { tabSessionById: { '1': { slow: 0.7, reverbIntensity: 0.3, volume: null, lockPitch: false } } };
  const storage = makeStorage({ siteSettings: { 'music.youtube.com': { slow: 1.1, reverbIntensity: 0, volume: null, lockPitch: false } } });
  const worker = loadBackground(storage, { sessionData });
  const state = await worker.send({ type: 'GET_POPUP_STATE', tabId: 1 });
  assert.equal(state.settings.slow, 1.1);
});

test('session persist: restart with a fresh Map preserves stored sessions from other tabs', async () => {
  const sessionData = { tabSessionById: { '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false } } };
  const storage = makeStorage();
  const worker = loadBackground(storage, { sessionData });

  const reply = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, settings: { slow: 0.9 } });

  assert.equal(reply.ok, true);
  assert.equal(sessionData.tabSessionById['7'].slow, 0.66, 'stored session for tab 7 survives a persist from a restarted worker');
  assert.equal(sessionData.tabSessionById['2'].slow, 0.9, 'the new tab session is persisted alongside it');
});

test('session persist: a transient write error does not latch; the next persist recovers', async () => {
  const sessionData = { tabSessionById: { '7': { slow: 0.66, reverbIntensity: 0.2, volume: null, lockPitch: false } } };
  const storage = makeStorage();
  const worker = loadBackground(storage, { sessionData });

  worker.failNextSessionSets(1);
  const failed = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, settings: { slow: 0.9 } });
  assert.equal(failed.ok, true);
  assert.equal(sessionData.tabSessionById['2'], undefined, 'the failed write stored nothing');
  assert.equal(sessionData.tabSessionById['7'].slow, 0.66, 'the failed write kept the stored session');

  const recovered = await worker.send({ type: 'SET_SITE_SETTINGS', tabId: 2, settings: { slow: 0.95 } });
  assert.equal(recovered.ok, true);
  assert.equal(sessionData.tabSessionById['2'].slow, 0.95, 'the retry after the transient error persists');
  assert.equal(sessionData.tabSessionById['7'].slow, 0.66, 'the recovered persist still unions the stored session');

  const state = await worker.send({ type: 'GET_POPUP_STATE', tabId: 7 });
  assert.equal(state.settings.slow, 0.66, 'reads recover too: the stored session hydrates after the transient error');
});

test('sync: a siteSettings storage change pushes a queue-built APPLY_TAB_STATE to matching tabs', async () => {
  const storage = makeStorage({
    siteSettings: { 'music.youtube.com': { slow: 0.9, reverbIntensity: 0.2, volume: 40, lockPitch: true } },
  });
  const worker = loadBackground(storage);
  worker.sentTabMessages.length = 0;
  worker.fireStorageChanged({
    siteSettings: {
      oldValue: { 'music.youtube.com': { slow: 1, reverbIntensity: 0, volume: null, lockPitch: false } },
      newValue: { 'music.youtube.com': { slow: 0.9, reverbIntensity: 0.2, volume: 40, lockPitch: true } },
    },
  }, 'local');
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  const push = worker.sentTabMessages.find((entry) => entry.message.type === 'APPLY_TAB_STATE');
  assert.ok(push, 'matching tab received a queue-built tab-state push');
  assert.equal(push.id, 1);
  assert.equal(push.message.settings.slow, 0.9);
  assert.equal(push.message.settings.reverbIntensity, 0.2);
  assert.equal(push.message.settings.lockPitch, true);
});
