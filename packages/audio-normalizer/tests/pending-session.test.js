'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BG = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const shared = require(path.join(ROOT, 'shared.js'));

function createSessionArea() {
  let data = {};
  return {
    get: async (key) => {
      if (key === undefined || key === null) return JSON.parse(JSON.stringify(data));
      const out = {};
      for (const k of (Array.isArray(key) ? key : [key])) out[k] = k in data ? JSON.parse(JSON.stringify(data[k])) : undefined;
      return out;
    },
    set: async (items) => { for (const [k, v] of Object.entries(items)) data[k] = JSON.parse(JSON.stringify(v)); },
    remove: async (key) => { delete data[key]; },
    _read: () => JSON.parse(JSON.stringify(data)),
  };
}

function loadBackground(session) {
  const sent = [];
  let onUpdated = null;
  const tab = { id: 7, url: 'https://example.com/watch' };
  const local = {
    get: async (keys) => {
      if (keys === null || keys === undefined) return {};
      if (Array.isArray(keys)) { const o = {}; for (const k of keys) o[k] = undefined; return o; }
      if (typeof keys === 'string') return { [keys]: undefined };
      const o = {}; for (const [k, d] of Object.entries(keys)) o[k] = d; return o;
    },
    set: async () => {},
    onChanged: { addListener() {} },
  };
  const storage = { local, session, onChanged: { addListener() {} } };
  const scripting = {
    executeScript: async (opts) => (opts.func && opts.func.name === 'installFrameGate'
      ? [{ frameId: 0, result: { host: 'example.com', excluded: false, present: true } }] : []),
    getRegisteredContentScripts: async () => [],
    registerContentScripts: async () => {},
    updateContentScripts: async () => {},
    unregisterContentScripts: async () => {},
  };
  const listeners = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Date, Math, Error, URL,
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage,
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
      },
      tabs: {
        query: async () => [tab],
        get: async () => tab,
        sendMessage: async (tabId, msg) => { sent.push(msg); return { ok: true }; },
        onUpdated: { addListener: (fn) => { onUpdated = fn; } },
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
  const sendMessage = (message) => new Promise((resolve) => {
    const ret = listeners[0](message, { tab: { id: 7 }, frameId: 0 }, resolve);
    if (ret !== true) resolve(undefined);
  });
  return { sendMessage, sent, onUpdated, tab };
}

test('transient enable survives a service-worker restart via versioned chrome.storage.session', async () => {
  const session = createSessionArea();
  const first = loadBackground(session);
  const res = await first.sendMessage({
    type: 'SET_SITE_STATE', siteKey: 'example.com', tabId: 7,
    set: { enabled: true, gainDb: 6 }, persist: false,
  });
  assert.equal(res.ok, true, 'transient enable accepted');
  const stored = session._read();
  const record = stored.tnPendingSessions;
  assert.ok(record, 'pending state written to storage.session');
  assert.equal(record.version, 1, 'record is versioned');
  assert.equal(record.states['7'].siteKey, 'example.com', 'tab entry persisted');
  assert.equal(record.states['7'].gainDb, 6, 'gain persisted');

  const restarted = loadBackground(session);
  assert.ok(typeof restarted.onUpdated === 'function', 'new worker listens for tab updates');
  restarted.onUpdated(7, { status: 'complete' }, restarted.tab);
  await new Promise((r) => setTimeout(r, 80));
  const applied = restarted.sent.find((m) => m.type === 'SET_DOCUMENT_STATE');
  assert.ok(applied, 'restarted worker applies the pending transient state');
  assert.equal(applied.enabled, true);
  assert.equal(applied.gainDb, 6);
  assert.equal(applied.transient, true);
  assert.deepEqual(session._read().tnPendingSessions.states, {}, 'entry deleted on apply');
});

test('pending state entry is removed when its tab is gone', async () => {
  const session = createSessionArea();
  const bg = loadBackground(session);
  await bg.sendMessage({
    type: 'SET_SITE_STATE', siteKey: 'example.com', tabId: 7,
    set: { enabled: true }, persist: false,
  });
  assert.ok(session._read().tnPendingSessions.states['7'], 'entry exists');
  await bg.sendMessage({
    type: 'SET_SITE_STATE', siteKey: 'example.com', tabId: 7,
    set: { enabled: false }, persist: true,
  });
  assert.deepEqual(session._read().tnPendingSessions.states, {}, 'persisted write clears the transient entry');
});
