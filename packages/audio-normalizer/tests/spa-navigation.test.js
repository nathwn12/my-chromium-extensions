'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const CS = fs.readFileSync(path.join(ROOT, 'content-script.js'), 'utf8');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const shared = require(path.join(ROOT, 'shared.js'));
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createWorld() {
  const hrefHolder = { value: 'https://example.com/watch' };
  const messageListeners = [];
  const runtimeCalls = [];
  const store = { 'site:example.com': { enabled: true, gainDb: 0, seq: 1, mirror: true } };
  const intervals = [];
  const signals = [];

  const busWindow = {
    postMessage(data) {
      signals.push(data);
      for (const fn of messageListeners.slice()) {
        try { fn({ data, source: busWindow }); } catch {}
      }
    },
    addEventListener(type, fn) { if (type === 'message') messageListeners.push(fn); },
    removeEventListener(type, fn) {
      const i = messageListeners.indexOf(fn);
      if (i >= 0) messageListeners.splice(i, 1);
    },
  };

  const isoHistory = {
    pushState() { return 'iso-original-push'; },
    replaceState() { return 'iso-original-replace'; },
  };
  const isolated = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => { const id = intervals.length + 1; intervals.push({ fn, ms, id }); return id; },
    clearInterval: (id) => { const i = intervals.findIndex((t) => t.id === id); if (i >= 0) intervals.splice(i, 1); },
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    location: { get href() { return hrefHolder.value; }, get hostname() { return new URL(hrefHolder.value).hostname; } },
    history: isoHistory,
    window: busWindow,
    chrome: {
      permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
      storage: {
        local: {
          get: async (keys) => {
            if (keys === null || keys === undefined) return { ...store };
            if (Array.isArray(keys)) { const o = {}; for (const k of keys) o[k] = store[k]; return o; }
            if (typeof keys === 'string') return { [keys]: store[keys] };
            const o = {}; for (const [k, d] of Object.entries(keys)) o[k] = k in store ? store[k] : d; return o;
          },
          set: async (items) => { Object.assign(store, items); },
        },
        onChanged: { addListener() {} },
      },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (msg) => {
          runtimeCalls.push(msg);
          if (msg && msg.type === 'CONTROL_HOOK') return { ok: true, alive: true, active: false };
          return { ok: true };
        },
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
    },
    document: {
      hidden: false, readyState: 'loading',
      documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute() { return null; } },
      addEventListener() {},
    },
  };
  isolated.globalThis = isolated;
  isolated.self = isolated;
  isolated.TabNormalizerShared = shared;
  vm.createContext(isolated);
  vm.runInContext(CS, isolated, { filename: 'content-script.js' });

  const mainHistory = {
    pushState(_state, _title, url) { hrefHolder.value = new URL(url, hrefHolder.value).href; return 'page-push-result'; },
    replaceState(_state, _title, url) { hrefHolder.value = new URL(url, hrefHolder.value).href; return 'page-replace-result'; },
  };
  class FakeMedia {
    constructor() { this.muted = false; this.paused = false; }
    addEventListener() {}
    removeEventListener() {}
    play() { return Promise.resolve(); }
    querySelectorAll() { return []; }
  }
  class FakeNode { connect() {} disconnect() {} }
  class FakeContext {
    constructor() {
      this.state = 'running'; this.sampleRate = 48000; this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const n = new FakeNode(); n.context = this; return n; }
    createMediaElementSource() { return new FakeNode(); }
    addEventListener() {} removeEventListener() {}
  }
  class FakeWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    connect() {} disconnect() {}
    set onprocessorerror(v) {} get onprocessorerror() { return null; }
  }
  const main = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    window: busWindow,
    document: {
      documentElement: { getAttribute: () => WORKLET_URL, setAttribute() {}, removeAttribute() {} },
      querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {},
    },
    location: { get href() { return hrefHolder.value; }, get hostname() { return new URL(hrefHolder.value).hostname; } },
    history: mainHistory,
    Element: FakeMedia, HTMLMediaElement: FakeMedia, AudioNode: FakeNode,
    AudioContext: FakeContext, OfflineAudioContext: FakeContext, AudioWorkletNode: FakeWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} }, DOMException: Error,
  };
  main.globalThis = main;
  vm.createContext(main);
  vm.runInContext(HOOK, main, { filename: 'page-hook.js' });

  return { hrefHolder, busWindow, isoHistory, mainHistory, isolated, main, runtimeCalls, intervals, signals };
}

const countSync = (calls) => calls.filter((m) => m && m.type === 'CONTROL_HOOK').length;

test('MAIN pushState signal drives the content script; fallback covers missed navigations', async () => {
  const w = createWorld();
  await sleep(80);
  const originalIsoPush = w.isoHistory.pushState;
  const originalMainPush = w.mainHistory.pushState;
  w.main.__tnHookV6('start', { gainDb: 0, workletUrl: WORKLET_URL });
  await sleep(80);
  assert.notEqual(w.mainHistory.pushState, originalMainPush, 'the MAIN-world history is patched');
  assert.notEqual(w.mainHistory.pushState, originalIsoPush, 'the patch is not the ISOLATED copy');
  assert.equal(w.isoHistory.pushState, originalIsoPush, 'the ISOLATED-world history is not patched');

  const before = countSync(w.runtimeCalls);
  const result = w.mainHistory.pushState({ x: 1 }, '', '/watch?v=2');
  assert.equal(result, 'page-push-result', 'the page keeps the original return value');
  await sleep(80);
  assert.ok(w.hrefHolder.value.includes('v=2'), 'the page URL changed');
  assert.ok(w.signals.some((m) => m && m.channel === 'tab-normalizer-v5' && m.type === 'tn-spa-navigation'),
    'the MAIN wrapper emitted the exact navigation signal');
  assert.ok(countSync(w.runtimeCalls) > before, 'the content script synced from the MAIN-world signal');

  const afterSignal = countSync(w.runtimeCalls);
  w.busWindow.postMessage({ type: 'tn-spa-navigation', channel: 'foreign' });
  w.busWindow.postMessage({ channel: 'tab-normalizer-v5', type: 'other' });
  await sleep(60);
  assert.equal(countSync(w.runtimeCalls), afterSignal, 'foreign messages are ignored');

  const beforeFallback = countSync(w.runtimeCalls);
  w.hrefHolder.value = 'https://example.com/watch?v=3';
  await sleep(2250);
  assert.ok(countSync(w.runtimeCalls) > beforeFallback, 'the 2 s fallback rescues a navigation with no signal');
  assert.ok(w.intervals.some((t) => t.ms === 2000), 'the fallback interval is 2 s');
});

test('cross-host SPA navigation destroys the previous hook and applies no gain to the new host', async () => {
  const w = createWorld();
  await sleep(80);
  w.main.__tnHookV6('start', { gainDb: 4, workletUrl: WORKLET_URL });
  await sleep(80);

  w.hrefHolder.value = 'https://other.example/watch';
  w.busWindow.postMessage({ channel: 'tab-normalizer-v5', type: 'tn-spa-navigation' });
  await sleep(150);

  const destroyIndex = w.runtimeCalls.findIndex((m) => m && m.type === 'CONTROL_HOOK' && m.action === 'destroy');
  assert.ok(destroyIndex >= 0, 'a host change destroys the previous host hook');
  const after = w.runtimeCalls.slice(destroyIndex + 1)
    .filter((m) => m && m.type === 'CONTROL_HOOK' && (m.action === 'start' || m.action === 'setGain'));
  assert.deepEqual(after, [], 'the unknown new host never receives the previous gain');
});

test('dispose restores the page history wrapper', async () => {
  const w = createWorld();
  await sleep(60);
  const original = w.mainHistory.pushState;
  w.main.__tnHookV6('start', { gainDb: 0, workletUrl: WORKLET_URL });
  await sleep(60);
  assert.notEqual(w.mainHistory.pushState, original);
  w.main.__tnHookV6('destroy', {});
  await sleep(40);
  assert.equal(w.mainHistory.pushState, original, 'dispose leaves the page history untouched');
});

test('MAIN replaceState query-only churn drives the content script', async () => {
  const w = createWorld();
  await sleep(80);
  w.main.__tnHookV6('start', { gainDb: 0, workletUrl: WORKLET_URL });
  await sleep(80);
  const before = countSync(w.runtimeCalls);
  const result = w.mainHistory.replaceState({ x: 2 }, '', '/watch?v=9&list=wl');
  assert.equal(result, 'page-replace-result', 'the page keeps the original replace return value');
  await sleep(80);
  assert.ok(w.hrefHolder.value.includes('v=9'), 'query-only URL changed');
  assert.ok(w.signals.some((m) => m && m.channel === 'tab-normalizer-v5' && m.type === 'tn-spa-navigation'),
    'replaceState emitted the navigation signal');
  assert.ok(countSync(w.runtimeCalls) > before, 'content script synced on query-only churn');
});
