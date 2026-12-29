'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const shared = require(path.join(ROOT, 'shared.js'));
const GLOBAL_DEFAULT_KEY = shared.GLOBAL_DEFAULT_KEY;

function createStore(initial = {}) {
  const store = JSON.parse(JSON.stringify(initial));
  const listeners = [];
  const sets = [];
  return {
    store,
    sets,
    async get(keys) {
      if (keys === null || keys === undefined) return clone(store);
      if (typeof keys === 'string') return { [keys]: clone(store[keys]) };
      const out = {};
      if (Array.isArray(keys)) {
        for (const k of keys) out[k] = clone(store[k]);
      } else {
        for (const [k, def] of Object.entries(keys)) {
          if (k in store) out[k] = clone(store[k]);
          else if (def !== undefined) out[k] = clone(def);
        }
      }
      return out;
    },
    async set(items) {
      sets.push(clone(items));
      await this.externalSet(items);
    },
    async externalSet(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: store[k], newValue: v };
        store[k] = clone(v);
      }
      for (const fn of [...listeners]) { try { fn(changes, 'local'); } catch {} }
    },
    async remove(key) { delete store[key]; },
    onChanged: { addListener(fn) { listeners.push(fn); } },
  };
}

async function loadOptions(storage) {
  const els = {};
  const make = (id) => (els[id] ||= {
    id, checked: false, value: '', textContent: '', handlers: {},
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
    async fire(type) { for (const fn of this.handlers[type] || []) await fn(); },
  });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error,
    document: { getElementById: make },
    navigator: { clipboard: { writeText: async () => {} } },
    chrome: {
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a), remove: (...a) => storage.remove(...a) },
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('shared.js'), sandbox, { filename: 'shared.js' });
  vm.runInContext(read('options.js'), sandbox, { filename: 'options.js' });
  await sleep(30);
  return { els, sandbox };
}

test('anysite: render reads the global default key into the switch', async () => {
  const off = await loadOptions(createStore({ [GLOBAL_DEFAULT_KEY]: false }));
  assert.equal(off.els['anysite-toggle'].checked, false, 'switch starts off when key is false');
  const on = await loadOptions(createStore({ [GLOBAL_DEFAULT_KEY]: true }));
  assert.equal(on.els['anysite-toggle'].checked, true, 'switch starts on when key is true');
  const missing = await loadOptions(createStore());
  assert.equal(missing.els['anysite-toggle'].checked, false, 'switch starts off when key is absent');
});

test('anysite: toggling the switch writes the global default key', async () => {
  const storage = createStore({ [GLOBAL_DEFAULT_KEY]: false });
  const page = await loadOptions(storage);
  page.els['anysite-toggle'].checked = true;
  await page.els['anysite-toggle'].fire('change');
  await sleep(30);
  assert.equal(storage.store[GLOBAL_DEFAULT_KEY], true, 'toggle on persists');
  assert.ok(storage.sets.some((s) => s[GLOBAL_DEFAULT_KEY] === true), 'one set carries the key');
  page.els['anysite-toggle'].checked = false;
  await page.els['anysite-toggle'].fire('change');
  await sleep(30);
  assert.equal(storage.store[GLOBAL_DEFAULT_KEY], false, 'toggle off persists');
});

test('anysite: a storage change updates the switch without writing back', async () => {
  const storage = createStore({ [GLOBAL_DEFAULT_KEY]: false });
  const page = await loadOptions(storage);
  const before = storage.sets.length;
  await storage.externalSet({ [GLOBAL_DEFAULT_KEY]: true });
  await sleep(30);
  assert.equal(page.els['anysite-toggle'].checked, true, 'external enable updates the switch');
  await storage.externalSet({ [GLOBAL_DEFAULT_KEY]: false });
  await sleep(30);
  assert.equal(page.els['anysite-toggle'].checked, false, 'external disable updates the switch');
  assert.equal(storage.sets.length, before, 'storage listener renders without writing back');
});

test('anysite: options.html exposes the labelled switch and loads shared.js; popup.html is unchanged', () => {
  const options = read('options.html');
  const popup = read('popup.html');
  assert.match(options, /<script src="shared\.js"><\/script>\s*<script src="options\.js"><\/script>/,
    'shared.js loads before options.js');
  assert.match(options, /<label class="toggle" for="anysite-toggle">\s*<input type="checkbox" id="anysite-toggle" role="switch">\s*<span>Normalize all sites<\/span>\s*<\/label>/,
    'labelled native switch with the required text');
  assert.match(options, /class="detail"[^>]*>[^<]*Per-site Exclude still wins/, 'detail explains Exclude wins');
  assert.equal((options.match(/id="anysite-toggle"/g) || []).length, 1, 'one anysite switch');
  assert.doesNotMatch(popup, /anysite|globalDefaultEnabled|Normalize all sites/i, 'no anysite control in the popup');
  assert.equal((popup.match(/id="toggle"/g) || []).length, 1, 'popup keeps its single site toggle');
  assert.equal((popup.match(/<input type="range"/g) || []).length, 3, 'popup keeps its three sliders');
  assert.equal((popup.match(/<button\b[^>]*>/g) || []).length, 2, 'popup keeps its two buttons');
});
