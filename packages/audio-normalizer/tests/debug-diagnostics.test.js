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

async function loadContent(storage) {
  const win = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    location: { href: 'https://example.com/watch', hostname: 'example.com' },
    document: { hidden: false, readyState: 'complete', documentElement: { getAttribute: () => null, removeAttribute() {}, setAttribute() {} }, addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] },
    window: {
      addEventListener(type, fn) { (win[type] ||= []).push(fn); },
      removeEventListener() {},
      postMessage() {},
    },
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a), remove: (...a) => storage.remove(...a) },
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
      },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async () => ({ ok: true }),
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.TabNormalizerShared = shared;
  vm.createContext(sandbox);
  vm.runInContext(read('content-script.js'), sandbox, { filename: 'content-script.js' });
  await sleep(50);
  return {
    fire(event) {
      for (const fn of win.message || []) fn({ data: event });
    },
  };
}

function debugEvent(event, n) {
  return { channel: 'tab-normalizer-v5', type: 'tn-debug-event', event: { ...event, n } };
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
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a), remove: (...a) => storage.remove(...a) },
        onChanged: { addListener() {} },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('options.js'), sandbox, { filename: 'options.js' });
  await sleep(30);
  return { els, make };
}

test('debug mode is off by default: no entries and no storage writes', async () => {
  const storage = createStore();
  const c = await loadContent(storage);
  c.fire(debugEvent({ type: 'route.select', route: 'worklet' }, 1));
  await sleep(60);
  assert.equal(storage.store.debugLog, undefined, 'no ring is created while off');
  assert.equal(storage.sets.some((s) => 'debugLog' in s), false, 'no log write while off');
});

test('debug mode records route, worklet and bypass events', async () => {
  const storage = createStore({ debugMode: true });
  const c = await loadContent(storage);
  for (const [i, event] of [
    { type: 'route.select', route: 'worklet' },
    { type: 'worklet.load' },
    { type: 'route.select', route: 'bypass' },
    { type: 'bypass.on' },
  ].entries()) c.fire(debugEvent(event, i));
  await sleep(120);
  const ring = storage.store.debugLog;
  assert.ok(Array.isArray(ring), 'a ring exists');
  const types = ring.map((e) => e.type);
  assert.ok(types.includes('route.select'), 'route is recorded');
  assert.ok(types.includes('worklet.load'), 'worklet load is recorded');
  assert.ok(types.includes('bypass.on'), 'bypass is recorded');
  assert.ok(ring.some((e) => e.route === 'worklet'), 'chosen route is kept');
});

test('debug ring is capped at 500 entries and drops the oldest', async () => {
  const storage = createStore({ debugMode: true });
  const c = await loadContent(storage);
  for (let i = 0; i < 505; i += 1) c.fire(debugEvent({ type: 'trim.apply', db: i }, i));
  await sleep(400);
  const ring = storage.store.debugLog;
  assert.equal(ring.length, 500, 'ring cap holds');
  assert.equal(ring[0].n, 5, 'oldest entries are dropped');
  assert.equal(ring[499].n, 504, 'newest entry is kept');
});

test('popup carries one cog and no debug controls', () => {
  const html = read('popup.html');
  const css = html;
  assert.equal((html.match(/id="settings-link"/g) || []).length, 1, 'one cog');
  assert.match(html, /<header>\s*<a id="settings-link"/, 'cog is first in the header');
  assert.match(html, /aria-label="Settings"/);
  assert.match(html, /title="Settings"/);
  assert.match(html, /href="options.html"/, 'cog opens the settings page');
  assert.doesNotMatch(html, /<a id="settings-link"[^>]*>[^<]*[A-Za-z]/, 'no visible text');
  assert.doesNotMatch(html, /Debug mode|Copy log|debug-log|debugLog/i, 'no debug controls in the popup');
  assert.match(css, /\.settings-cog[^}]*width: 28px[^}]*height: 28px/s);
  assert.match(css, /\.settings-cog:focus-visible/);
  assert.match(html, /width="18" height="18" fill="currentColor"/, '18 px currentColor icon');
});

test('settings page exposes the diagnostics card and manifest entry', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const html = read('options.html');
  assert.deepEqual(manifest.options_ui, { page: 'options.html', open_in_tab: true });
  assert.match(html, /&#8592;/, 'back arrow');
  assert.match(html, /<h1[^>]*>Settings<\/h1>/);
  assert.match(read('ui-kit/components.css'), /\.card[\s\S]*?border-radius: var\(--radius-md\)/);
  assert.match(read('ui-kit/tokens.css'), /--radius-md:\s*12px/);
  assert.match(html, /href="ui-kit\/tokens\.css"/);
  assert.match(html, /href="ui-kit\/components\.css"/);
  assert.match(html, /class="options"/);
  const kit = read('ui-kit/tokens.css');
  assert.match(kit, /#0F1218[\s\S]*#171C25[\s\S]*#262E3C[\s\S]*#E8EBF2[\s\S]*#8A93A6/);
  assert.match(html, /Debug mode/);
  assert.match(html, /Copy log/);
  assert.match(html, /<textarea id="debug-log" readonly/);
});

test('settings toggle persists and clearing it removes the ring', async () => {
  const storage = createStore({ debugMode: false, debugLog: [{ t: 1, type: 'worklet.load' }] });
  const page = await loadOptions(storage);
  assert.equal(page.els['debug-toggle'].checked, false, 'default off');
  page.els['debug-toggle'].checked = true;
  await page.els['debug-toggle'].fire('change');
  await sleep(30);
  assert.equal(storage.store.debugMode, true, 'toggle is persisted');
  const reloaded = await loadOptions(storage);
  assert.equal(reloaded.els['debug-toggle'].checked, true, 'toggle survives reload');
  assert.match(reloaded.els['debug-log'].value, /worklet\.load/, 'last 200 lines are rendered');
  page.els['debug-toggle'].checked = false;
  await page.els['debug-toggle'].fire('change');
  await sleep(30);
  assert.equal(storage.store.debugLog, undefined, 'off clears entries');
});

test('page hook emits every required diagnostic with short error codes', () => {
  const src = read('page-hook.js').replace(/\r\n/g, '\n');
  for (const type of ['route.select', 'context.state', 'gesture.wait', 'worklet.load', 'worklet.fail', 'trim.apply', 'bypass.on', 'bypass.off', 'error']) {
    assert.ok(src.includes("type: '" + type + "'") || src.includes("'" + type + "'"), 'emits ' + type);
  }
  assert.match(src, /type: 'error', code: debugErrorCode\(state\.lastError\)/);
  assert.doesNotMatch(src, /code: state\.lastError/, 'no raw error text in the log');
  assert.match(src, /window\.postMessage\(\{ channel: NAV_CHANNEL, type: DEBUG_SIGNAL, event \}/, 'page-context bridge');
});
