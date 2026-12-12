'use strict';
// Meter path, end to end without a browser: page-hook.js subscribes to the
// worklet port and answers status(), and content-script.js caches that
// snapshot and returns it on GET_DOCUMENT_STATUS. Silent: VM stubs only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8').replace(/\r\n/g, '\n');
const shared = require('../shared.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';

const METER = {
  type: 'meter',
  integratedLufs: -16.4,
  shortTermLufs: -14.2,
  momentaryLufs: -13.8,
  truePeakDb: -1.05,
  appliedGainDb: 3.5,
  normGainDb: 3.5,
  userTrimDb: 0,
  mode: 'normalize',
  warm: true,
};

function loadHook() {
  const nodes = [];
  class FakeElement {
    constructor() {
      this._listeners = Object.create(null);
      this.tagName = 'VIDEO';
      this.src = '';
    }
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
    removeEventListener() {}
    dispatch(type) {
      for (const fn of (this._listeners[type] || []).slice()) {
        try { fn.call(this, { type, target: this }); } catch {}
      }
    }
    play() { this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); }
    querySelectorAll() { return []; }
  }
  class FakeNode { connect() {} disconnect() {} }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new FakeNode();
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() {}
    close() { return Promise.resolve(); }
    createGain() { const node = new FakeNode(); node.context = this; return node; }
    createMediaElementSource(el) {
      const node = new FakeNode();
      node.context = this;
      this.source = node;
      return node;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  class FakeWorkletNode {
    constructor() {
      this.posted = [];
      this.port = {
        postMessage: (message) => { this.posted.push(message); },
        onmessage: null,
      };
      nodes.push(this);
    }
    connect() {}
    disconnect() {}
    set onprocessorerror(value) { this._error = value; }
    get onprocessorerror() { return this._error || null; }
  }
  const sandbox = {
    window: {
      addEventListener() {}, removeEventListener() {}, postMessage() {},
      AudioContext: FakeContext, OfflineAudioContext: FakeContext,
    },
    document: {
      documentElement: { getAttribute: () => WORKLET_URL, setAttribute() {}, removeAttribute() {} },
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    },
    location: { href: 'https://example.com/watch', origin: 'https://example.com', hostname: 'example.com' },
    Element: FakeElement,
    HTMLMediaElement: FakeElement,
    AudioNode: FakeNode,
    AudioContext: FakeContext,
    OfflineAudioContext: FakeContext,
    AudioWorkletNode: FakeWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    DOMException,
    URL,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('page-hook.js'), sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  return { control, nodes, FakeElement };
}

test('page-hook: START subscribes the worklet meter and STOP unsubscribes it', async () => {
  const h = loadHook();
  h.control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  await sleep(40);
  const el = new h.FakeElement();
  el.src = 'https://example.com/clip.mp4';
  await el.play();
  await sleep(120);
  assert.ok(h.nodes.length > 0, 'a worklet node was wired');
  const node = h.nodes[h.nodes.length - 1];
  assert.ok(
    node.posted.some((m) => m.type === 'set-metering' && m.enabled === true),
    'START enables metering on the wired session',
  );
  assert.equal(typeof node.port.onmessage, 'function', 'the hook subscribes to meter snapshots');

  node.port.onmessage({ data: METER });
  const live = h.control('status', {});
  assert.equal(live.meter.shortTermLufs, -14.2, 'status forwards short-term LUFS');
  assert.equal(live.meter.appliedGainDb, 3.5, 'status forwards applied gain');
  assert.equal(live.meter.truePeakDb, -1.05, 'status forwards true-peak');

  h.control('stop', {});
  const stopped = h.control('status', {});
  assert.equal(stopped.meter, null, 'STOP clears the cached meter');
  assert.ok(
    node.posted.some((m) => m.type === 'set-metering' && m.enabled === false),
    'STOP unsubscribes the worklet meter',
  );
});

test('page-hook: non-finite meter fields are reported as null, never NaN', async () => {
  const h = loadHook();
  h.control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  await sleep(40);
  const el = new h.FakeElement();
  el.src = 'https://example.com/clip.mp4';
  await el.play();
  await sleep(120);
  const node = h.nodes[h.nodes.length - 1];
  node.port.onmessage({
    data: { type: 'meter', integratedLufs: -Infinity, shortTermLufs: -Infinity, momentaryLufs: -Infinity, truePeakDb: -Infinity, appliedGainDb: 0, normGainDb: 0, userTrimDb: 0, mode: 'normalize', warm: false },
  });
  const live = h.control('status', {});
  assert.equal(live.meter.shortTermLufs, null);
  assert.equal(live.meter.truePeakDb, null);
  assert.equal(live.meter.appliedGainDb, 0);
  assert.ok(!Number.isNaN(live.meter.momentaryLufs));
});

function createStore(initial = {}) {
  const store = JSON.parse(JSON.stringify(initial));
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  return {
    async get(keys) {
      if (keys === null || keys === undefined) return clone(store);
      if (typeof keys === 'string') return { [keys]: clone(store[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) out[key] = clone(store[key]);
        return out;
      }
      return {};
    },
    onChanged: { addListener() {} },
  };
}

async function loadContent(opts = {}) {
  const store = createStore(opts.seed ?? {
    'site:example.com': { enabled: true, gainDb: 0, seq: 1, mirror: true },
  });
  const deferred = [];
  const runtimeListeners = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    location: { href: opts.href ?? 'https://example.com/watch' },
    chrome: {
      storage: {
        local: { get: (...a) => store.get(...a), set: async () => {} },
        onChanged: { addListener: (fn) => store.onChanged.addListener(fn) },
      },
      runtime: {
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        sendMessage: async (msg) => {
          if (msg && msg.type === 'CONTROL_HOOK') {
            return new Promise((resolve) => deferred.push({ action: msg.action, resolve }));
          }
          if (msg && msg.type === 'INJECT_PAGE_HOOK') {
            return { ok: false, error: 'test: injection suppressed' };
          }
          return { ok: true };
        },
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
    },
    window: { addEventListener() {}, removeEventListener() {}, postMessage() {} },
    document: {
      hidden: false,
      readyState: 'loading',
      documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute() { return null; } },
      addEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.TabNormalizerShared = shared;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('content-script.js'), sandbox, { filename: 'content-script.js' });
  await sleep(60);
  const sendMessage = (message) => new Promise((resolve) => {
    const ret = runtimeListeners[0](message, {}, resolve);
    if (ret !== true) resolve(undefined);
  });
  return { deferred, sendMessage };
}

test('content-script: the cached hook meter reaches GET_DOCUMENT_STATUS', async () => {
  const h = await loadContent();
  assert.deepEqual(h.deferred.map((d) => d.action), ['start', 'setGain']);
  h.deferred[1].resolve({
    ok: true, alive: true, active: true, processing: true, unprocessed: 0, error: '', meter: METER,
  });
  await sleep(20);
  const status = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.ok(status.meter, 'the status reply carries a meter');
  assert.equal(status.meter.shortTermLufs, -14.2);
  assert.equal(status.meter.appliedGainDb, 3.5);
});

test('content-script: a receipt without a meter reports none', async () => {
  const h = await loadContent();
  h.deferred[1].resolve({
    ok: true, alive: true, active: true, processing: false, unprocessed: 0, error: '',
  });
  await sleep(20);
  const status = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(status.meter, null, 'no worklet meter, no readout data');
});

test('page-hook: meter forwards per-site target and ceiling when the worklet sends them', async () => {
  const h = loadHook();
  h.control('start', { gainDb: 0, targetLufs: -20, ceilingDb: -3, workletUrl: WORKLET_URL });
  await sleep(40);
  const el = new h.FakeElement();
  el.src = 'https://example.com/clip.mp4';
  await el.play();
  await sleep(120);
  const node = h.nodes[h.nodes.length - 1];
  assert.ok(node.posted.some((m) => m.type === 'set-target-lufs' && m.targetLufs === -20), 'START target reaches the worklet port');
  assert.ok(node.posted.some((m) => m.type === 'set-ceiling-db' && m.ceilingDb === -3), 'START ceiling reaches the worklet port');
  h.control('setTargetLufs', { targetLufs: -18 });
  assert.ok(node.posted.some((m) => m.type === 'set-target-lufs' && m.targetLufs === -18), 'live target change forwards');
  node.port.onmessage({ data: { ...METER, targetLufs: -18, ceilingDb: -3 } });
  const live = h.control('status', {});
  assert.equal(live.targetLufs, -18, 'status reports the live target');
  assert.equal(live.ceilingDb, -3, 'status reports the live ceiling');
  assert.equal(live.meter.targetLufs, -18, 'meter forwards targetLufs');
  assert.equal(live.meter.ceilingDb, -3, 'meter forwards ceilingDb');
});

test('content-script: music.youtube.com never adopts the youtube record', async () => {
  const h = await loadContent({
    href: 'https://music.youtube.com/watch',
    seed: {
      'site:youtube.com': { enabled: true, gainDb: 5, targetLufs: -21, ceilingDb: -3, seq: 1, mirror: true },
      'site:music.youtube.com': { enabled: false, seen: true, gainDb: 3, targetLufs: -20, ceilingDb: -2, seq: 1, mirror: false },
    },
  });
  const status = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(status.enabled, false, 'music stays off without its own opt-in');
  assert.equal(status.gainDb, 3, 'music reads only its own trim, not youtube trim');
  assert.equal(status.targetLufs, -20, 'music reads only its own target, not youtube target');
  assert.equal(status.ceilingDb, -2, 'music reads only its own ceiling');
  assert.ok(!h.deferred.some((d) => d.action === 'start'), 'no START issued on the music frame');
});

test('content-script: music.youtube.com with its own opt-in record starts normally', async () => {
  const h = await loadContent({
    href: 'https://music.youtube.com/watch',
    seed: { 'site:music.youtube.com': { enabled: true, gainDb: 2, targetLufs: -18, ceilingDb: -2, seq: 1, mirror: true } },
  });
  const status = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(status.enabled, true, 'own opt-in enables music');
  assert.equal(status.gainDb, 2);
  assert.equal(status.targetLufs, -18);
});

test('content-script: global default alone never starts music, ordinary host still starts', async () => {
  const music = await loadContent({ href: 'https://music.youtube.com/watch', seed: { globalDefaultEnabled: true } });
  assert.ok(!music.deferred.some((d) => d.action === 'start'), 'no START on music from global default alone');
  const ordinary = await loadContent({ href: 'https://example.com/watch', seed: { globalDefaultEnabled: true } });
  assert.ok(ordinary.deferred.some((d) => d.action === 'start'), 'ordinary host starts under global default');
});
