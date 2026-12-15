'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const POPUP = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
const shared = require(path.join(ROOT, 'shared.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function el(id) {
  return {
    id, textContent: '', checked: false, disabled: false, value: '0',
    dataset: {}, addEventListener(type, fn) { (this.listeners ||= {})[type] = fn; },
  };
}

function loadPopup() {
  const elements = {};
  const get = (id) => (elements[id] ||= el(id));
  const intervals = [];
  const tabsSent = [];
  let storageChanged = null;
  const sandbox = {
    document: { getElementById: get },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 7, url: 'https://example.com/watch' }],
        sendMessage: async (id, msg) => { tabsSent.push(msg); return { ok: true, siteKey: 'example.com', enabled: true, gainDb: 0, hookAlive: true, hookActive: false, processing: false, lastError: '' }; },
      },
      runtime: {
        sendMessage: async (msg) => ({ ok: true, enabled: true, gainDb: 0, excluded: false, siteKey: 'example.com' }),
      },
      storage: { onChanged: { addListener: (fn) => { storageChanged = fn; } } },
    },
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.TabNormalizerShared = shared;
  vm.createContext(sandbox);
  vm.runInContext(POPUP, sandbox, { filename: 'popup.js' });
  return { intervals, tabsSent, getStorageChanged: () => storageChanged };
}

test('popup polls for the live meter at 200 ms and refreshes on storage change', async () => {
  const p = loadPopup();
  await sleep(80);
  assert.ok(p.intervals.length >= 1, 'a fallback poll exists');
  assert.ok(p.intervals.every((t) => t.ms === 200), 'poll interval is 200 ms (got ' + p.intervals.map((t) => t.ms).join(',') + ')');

  const onChange = p.getStorageChanged();
  assert.equal(typeof onChange, 'function', 'popup subscribes to storage changes');
  const before = p.tabsSent.length;
  onChange({ 'site:example.com': { oldValue: { gainDb: 0 }, newValue: { gainDb: 3 } } }, 'local');
  await sleep(80);
  assert.ok(p.tabsSent.some((m) => m.type === 'GET_DOCUMENT_STATUS'), 'a stored change pushes an immediate status refresh');
  assert.ok(p.tabsSent.length > before, 'status is read without waiting for the poll');
});
