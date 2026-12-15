'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BG = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const shared = require(path.join(ROOT, 'shared.js'));

function loadBackground(initial) {
  const store = JSON.parse(JSON.stringify(initial));
  let installed = null;
  const executed = [];
  const tab = { id: 7, url: 'https://www.example.com/watch' };
  const scripting = {
    executeScript: async (opts) => {
      executed.push({ ...opts, funcName: opts.func ? opts.func.name : null });
      if (opts.func && opts.func.name === 'installFrameGate') {
        return [{ frameId: 7, result: { host: 'www.example.com', excluded: false, present: false } }];
      }
      return [];
    },
    getRegisteredContentScripts: async () => [],
    registerContentScripts: async () => {},
    updateContentScripts: async () => {},
    unregisterContentScripts: async () => {},
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Date, Math, Error, URL,
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage: {
        local: {
          get: async (keys) => {
            if (keys === null || keys === undefined) return JSON.parse(JSON.stringify(store));
            if (Array.isArray(keys)) {
              const out = {};
              for (const k of keys) out[k] = JSON.parse(JSON.stringify(store[k]));
              return out;
            }
            if (typeof keys === 'string') return { [keys]: JSON.parse(JSON.stringify(store[keys])) };
            const out = {};
            for (const [k, d] of Object.entries(keys || {})) out[k] = k in store ? JSON.parse(JSON.stringify(store[k])) : d;
            return out;
          },
          set: async () => {},
        },
        onChanged: { addListener() {} },
      },
      runtime: {
        onMessage: { addListener() {} },
        onStartup: { addListener() {} },
        onInstalled: { addListener: (fn) => { installed = fn; } },
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
      tabs: {
        query: async () => [tab],
        get: async () => tab,
        sendMessage: async () => ({ ok: true }),
        onUpdated: { addListener() {} },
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
  return { installed, executed };
}

const enabled = { 'site:example.com': { enabled: true, gainDb: 3, seq: 1, mirror: true } };

test('on update: enabled-site frames get hook destroy then a fresh MAIN page-hook', async () => {
  const bg = loadBackground(enabled);
  assert.equal(typeof bg.installed, 'function', 'onInstalled listener registered');
  await bg.installed({ reason: 'update' });
  await new Promise((r) => setTimeout(r, 80));
  const destroy = bg.executed.filter((c) => c.funcName === 'tnHookTeardownAll' && c.args && c.args[0] === 'destroy');
  const inject = bg.executed.filter((c) => c.files && c.files.indexOf('page-hook.js') !== -1 && c.world === 'MAIN');
  assert.ok(destroy.length > 0, 'update destroys the stale MAIN hook in every frame');
  assert.ok(inject.length > 0, 'update injects the new MAIN hook into the enabled site');
  const destroyAt = bg.executed.indexOf(destroy[0]);
  const injectAt = bg.executed.indexOf(inject[0]);
  assert.ok(destroyAt < injectAt, 'destroy precedes re-injection');
});

test('on fresh install: no teardown or MAIN hook injection churn', async () => {
  const bg = loadBackground(enabled);
  await bg.installed({ reason: 'install' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(bg.executed.filter((c) => c.funcName === 'tnHookTeardownAll').length, 0, 'no destroy on install');
  assert.equal(bg.executed.filter((c) => c.files && c.files.indexOf('page-hook.js') !== -1).length, 0, 'no re-injection on install');
});

test('on update: a site with no enabled record keeps its stale hook alone', async () => {
  const bg = loadBackground({});
  await bg.installed({ reason: 'update' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(bg.executed.filter((c) => c.funcName === 'tnHookTeardownAll').length, 0, 'no enabled site, no teardown');
});
