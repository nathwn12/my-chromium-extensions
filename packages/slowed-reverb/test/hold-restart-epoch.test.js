'use strict';

/* global require, __dirname */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Two worker boots sharing one session store, with a frozen clock (same-ms restart). */
function loadWorker(sessionData, nowMs) {
  const listeners = [];
  const sent = [];
  const sandbox = {
    console,
    URL,
    TextEncoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [nowMs])); }
      static now() { return nowMs; }
    },
    chrome: {
      storage: {
        local: { async get(keys) { const out = {}; if (keys && typeof keys === 'object') for (const k of Object.keys(keys)) out[k] = keys[k]; return out; }, async set() {} },
        session: {
          async get(keys) {
            const out = {};
            if (keys && typeof keys === 'object') for (const [k, fallback] of Object.entries(keys)) out[k] = k in sessionData ? clone(sessionData[k]) : clone(fallback);
            else if (typeof keys === 'string') out[keys] = clone(sessionData[keys]);
            return out;
          },
          async set(items) { Object.assign(sessionData, clone(items)); },
        },
        onChanged: { addListener() {} },
      },
      runtime: { onMessage: { addListener: (fn) => listeners.push(fn) }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, getURL: (n) => n },
      tabs: {
        query: async () => [{ id: 1, url: 'https://music.youtube.com/watch?v=abc' }],
        get: async (id) => ({ id, url: 'https://music.youtube.com/watch?v=abc' }),
        sendMessage: async (tabId, message) => { sent.push({ tabId, message: clone(message) }); return { ok: true }; },
        onUpdated: { addListener() {} }, onRemoved: { addListener() {} }, onReplaced: { addListener() {} },
      },
      scripting: { executeScript: async () => [] },
    },
  };
  sandbox.self = sandbox;
  sandbox.importScripts = (...files) => { for (const f of files) vm.runInContext(read(f), sandbox, { filename: f }); };
  vm.createContext(sandbox);
  vm.runInContext(read('background.js'), sandbox, { filename: 'background.js' });
  return {
    sent,
    send(message, sender = {}) {
      return new Promise((resolve) => {
        const returns = listeners[0](message, sender, resolve);
        if (returns !== true) resolve(undefined);
      });
    },
  };
}

test('HOLD MAJOR1 (same-ms restart): a restarted worker builds above the pre-restart sequence', async () => {
  const sessionData = {};
  const nowMs = 1767225600000;
  const first = loadWorker(sessionData, nowMs);
  const before = await first.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 });
  assert.equal(typeof before.buildSequence, 'number', 'precondition: pre-restart build carries a sequence');

  const restarted = loadWorker(sessionData, nowMs);
  const after = await restarted.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 });
  assert.ok(
    after.buildSequence > before.buildSequence,
    'post-restart sequence ' + after.buildSequence + ' exceeds retained ' + before.buildSequence + ' even when both boots share the same millisecond'
  );
});

test('HOLD MAJOR1 (same-ms restart): every pushed payload after restart is above the retained sequence', async () => {
  const sessionData = {};
  const nowMs = 1767225600000;
  const first = loadWorker(sessionData, nowMs);
  const before = await first.send({ type: 'GET_TAB_RUNTIME_STATE', tabId: 1 });
  const restarted = loadWorker(sessionData, nowMs);
  const pushed = await restarted.send({ type: 'ENSURE_TAB_HOOKS', tabId: 1 });
  assert.equal(pushed.ok, true, 'precondition: post-restart push succeeds');
  const payloads = restarted.sent.filter((e) => e.tabId === 1 && e.message && e.message.type === 'APPLY_TAB_STATE');
  assert.ok(payloads.length >= 1, 'precondition: a payload was pushed');
  assert.ok(
    payloads.every((e) => e.message.buildSequence > before.buildSequence),
    'every post-restart pushed sequence exceeds the retained sequence; got ' + JSON.stringify(payloads.map((e) => e.message.buildSequence))
  );
});
