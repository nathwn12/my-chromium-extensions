'use strict';

/* global require, __dirname, setImmediate */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const KEY = 'slowedReverbTabState';
const readSource = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));

function makeStores(initialLocal = {}, initialSession = {}) {
  const local = clone(initialLocal);
  const session = clone(initialSession);
  const sessionReads = [];
  return {
    sessionReads,
    sessionSnapshot: () => clone(session[KEY]),
    local: {
      async get(keys) {
        if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
          const out = {};
          for (const [key, fallback] of Object.entries(keys)) out[key] = key in local ? clone(local[key]) : clone(fallback);
          return out;
        }
        if (typeof keys === 'string') return { [keys]: clone(local[keys]) };
        return clone(local);
      },
      async set(items) {
        Object.assign(local, clone(items));
      },
    },
    session: {
      async get(keys) {
        const key = typeof keys === 'string' ? keys : Object.keys(keys || {})[0];
        sessionReads.push(key);
        if (typeof keys === 'string') return { [key]: clone(session[key]) };
        const out = {};
        for (const name of Object.keys(keys || {})) out[name] = clone(session[name]);
        return out;
      },
      async set(items) {
        Object.assign(session, clone(items));
      },
    },
  };
}

function loadBackground(stores) {
  const handlers = [];
  const tab = { id: 1, url: 'https://music.youtube.com/watch?v=song' };
  const sandbox = {
    console,
    URL,
    TextEncoder,
    crypto: require('node:crypto').webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => { throw new TypeError('Failed to fetch'); },
    chrome: {
      storage: {
        local: { get: (keys) => stores.local.get(keys), set: (items) => stores.local.set(items) },
        session: { get: (keys) => stores.session.get(keys), set: (items) => stores.session.set(items) },
        onChanged: { addListener() {} },
      },
      runtime: {
        onMessage: { addListener: (fn) => handlers.push(fn) },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
        getURL: (name) => name,
      },
      tabs: {
        query: async () => [tab],
        get: async (id) => (id === tab.id ? tab : null),
        sendMessage: async () => ({ ok: true }),
        onUpdated: { addListener() {} },
        onRemoved: { addListener() {} },
        onReplaced: { addListener() {} },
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
    sandbox,
    map(name) {
      return vm.runInContext('Array.from(' + name + '.entries())', sandbox);
    },
    send(message) {
      return new Promise((resolve) => {
        const replied = handlers[0](message, { tab }, resolve);
        if (replied !== true) resolve(undefined);
      });
    },
  };
}

const settle = async (rounds = 10) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('worker state survives a simulated restart and rehydrates', async () => {
  const stores = makeStores();
  const first = loadBackground(stores);
  await settle();

  const bypass = await first.send({ type: 'SET_TAB_BYPASS', tabId: 1, bypass: true });
  const settings = await first.send({
    type: 'SET_SITE_SETTINGS',
    tabId: 1,
    siteKey: 'music.youtube.com',
    settings: { slow: 0.75 },
  });
  assert.equal(bypass.ok, true);
  assert.equal(settings.ok, true);
  await settle();

  const snapshot = stores.sessionSnapshot();
  assert.deepEqual(snapshot.bypass, [[1, 'music.youtube.com']]);
  assert.equal(snapshot.session[0][1].slow, 0.75);
  assert.equal(stores.sessionReads.filter((key) => key === KEY).length, 1);

  const second = loadBackground(stores);
  await settle();

  assert.equal(JSON.stringify(second.map('tabBypassById')), JSON.stringify([[1, 'music.youtube.com']]));
  assert.equal(second.map('tabSessionById')[0][1].slow, 0.75);
  assert.equal(stores.sessionReads.filter((key) => key === KEY).length, 2, 'one rehydrate per worker');
  await vm.runInContext('hydrateTabStateOnce()', second.sandbox);
  assert.equal(stores.sessionReads.filter((key) => key === KEY).length, 2, 'idempotent within a worker');
});

test('worker: the one-shot session flag is replaced by a per-worker hydration guard', () => {
  const source = readSource('background.js');
  assert.equal(source.includes('slowedReverbRehydrated'), false);
  assert.match(source, /TAB_STATE_SESSION_KEY = 'slowedReverbTabState'/);
  assert.match(source, /await hydrateTabStateOnce()/);
});
