'use strict';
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
const NAV_CHANNEL = 'tab-normalizer-v5';
const METER_SIGNAL = 'tn-control-meter';
const STATUS_SIGNAL = 'tn-control-status';

const METER = {
  type: 'meter',
  integratedLufs: -16.4,
  shortTermLufs: -14.2,
  momentaryLufs: -13.8,
  truePeakDb: -1.05,
  appliedGainDb: 3.5,
  normGainDb: 3.5,
  userTrimDb: 0,
  targetLufs: -16,
  ceilingDb: -1,
  mode: 'normalize',
  warm: true,
};

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function loadHook() {
  const nodes = [];
  const posted = [];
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
  const windowStub = {
    addEventListener() {}, removeEventListener() {},
    postMessage(msg, target) { posted.push({ msg, target }); },
    AudioContext: FakeContext, OfflineAudioContext: FakeContext,
  };
  const sandbox = {
    window: windowStub,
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
  return { control, nodes, posted, FakeElement };
}

async function wireWorkletHook() {
  const h = loadHook();
  h.control('start', { gainDb: 2, targetLufs: -18, ceilingDb: -2, workletUrl: WORKLET_URL });
  await sleep(40);
  const el = new h.FakeElement();
  el.src = 'https://example.com/clip.mp4';
  await el.play();
  await sleep(120);
  assert.ok(h.nodes.length > 0, 'a worklet node was wired');
  return { ...h, node: h.nodes[h.nodes.length - 1] };
}

test('MAIN hook pushes a full status snapshot with meter on tn-control-meter when a worklet meter arrives', async () => {
  const h = await wireWorkletHook();
  assert.equal(typeof h.node.port.onmessage, 'function', 'worklet meter port is subscribed');
  assert.equal(h.posted.filter((p) => p.msg && p.msg.type === METER_SIGNAL).length, 0,
    'no control meter signal before a worklet meter arrives');

  const before = h.posted.length;
  h.node.port.onmessage({ data: METER });
  const signals = h.posted.slice(before).map((p) => p.msg).filter((m) => m && m.type === METER_SIGNAL);
  assert.equal(signals.length, 1, 'exactly one direct meter signal is posted');
  assert.equal(h.posted[before].target, '*', 'posted to the page window');
  const signal = signals[0];
  assert.equal(signal.channel, NAV_CHANNEL, 'signal carries the navigation channel');
  assert.equal(signal.result.ok, true);
  assert.equal(signal.result.alive, true);
  assert.equal(signal.result.active, true);
  assert.equal(signal.result.gainDb, 2, 'snapshot carries live hook state');
  assert.equal(signal.result.targetLufs, -18);
  assert.equal(signal.result.ceilingDb, -2);
  assert.deepEqual(Object.keys(signal.result).sort(), Object.keys(h.control('status', {})).sort(),
    'the signal carries the full status snapshot, not just the meter');
  assert.ok(signal.result.meter, 'snapshot includes the meter');
  assert.equal(signal.result.meter.shortTermLufs, -14.2);
  assert.equal(signal.result.meter.appliedGainDb, 3.5);
  assert.equal(signal.result.meter.truePeakDb, -1.05);
  assert.equal(signal.result.meter.targetLufs, -16);
  assert.equal(signal.result.meter.warm, true);
  assert.ok(Number.isFinite(signal.result.meter.at), 'meter carries a timestamp');
  assert.deepEqual(signal.result, h.control('status', {}), 'signal result matches the hook status');

  h.node.port.onmessage({ data: { type: 'not-a-meter' } });
  assert.equal(h.posted.slice(before).filter((p) => p.msg && p.msg.type === METER_SIGNAL).length, 1,
    'non-meter port messages do not push a control signal');
});

function createCountedStorage(initial = {}) {
  const store = clone(initial);
  const getCalls = [];
  const changedListeners = [];
  return {
    getCalls,
    onChanged: {
      addListener(fn) { changedListeners.push(fn); },
      removeListener(fn) {
        const idx = changedListeners.indexOf(fn);
        if (idx !== -1) changedListeners.splice(idx, 1);
      },
      emit(changes, area = 'local') {
        for (const fn of changedListeners.slice()) { try { fn(clone(changes), area); } catch {} }
      },
    },
    async get(keys) {
      getCalls.push(keys);
      if (keys === null || keys === undefined) return clone(store);
      if (typeof keys === 'string') return { [keys]: clone(store[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) out[key] = clone(store[key]);
        return out;
      }
      const out = {};
      for (const [key, def] of Object.entries(keys || {})) {
        if (def === undefined) continue;
        out[key] = key in store ? clone(store[key]) : clone(def);
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: clone(store[key]), newValue: clone(value) };
        store[key] = clone(value);
      }
      this.onChanged.emit(changes, 'local');
    },
  };
}

async function loadContentDirect() {
  const storage = createCountedStorage({
    'site:example.com': { enabled: true, gainDb: 0, seq: 1, mirror: true },
  });
  const deferred = [];
  const controlCalls = [];
  const pendingTimers = new Map();
  const clock = Date.now();
  const sandboxSetTimeout = (fn, ms, ...args) => {
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      fn(...args);
    }, ms);
    pendingTimers.set(handle, ms);
    return handle;
  };
  const sandboxClearTimeout = (handle) => {
    pendingTimers.delete(handle);
    clearTimeout(handle);
  };
  const clearPendingTimers = () => {
    for (const handle of pendingTimers.keys()) sandboxClearTimeout(handle);
  };
  const sandboxDate = class extends Date {
    static now() { return clock; }
  };
  const runtimeListeners = [];
  const removedRuntime = [];
  const windowListeners = Object.create(null);
  const removedWindowListeners = [];
  const windowStub = {
    addEventListener(t, fn) { (windowListeners[t] = windowListeners[t] || []).push(fn); },
    removeEventListener(t, fn) {
      removedWindowListeners.push({ t, fn });
      const list = windowListeners[t] || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    postMessage() {},
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: sandboxSetTimeout, clearTimeout: sandboxClearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date: sandboxDate, Math, Error, URL,
    location: { href: 'https://example.com/watch' },
    chrome: {
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a) },
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
      },
      runtime: {
        onMessage: {
          addListener: (fn) => runtimeListeners.push(fn),
          removeListener: (fn) => {
            removedRuntime.push(fn);
            const idx = runtimeListeners.indexOf(fn);
            if (idx !== -1) runtimeListeners.splice(idx, 1);
          },
        },
        sendMessage: async (msg) => {
          if (msg && msg.type === 'CONTROL_HOOK') {
            controlCalls.push(msg.action);
            return new Promise((resolve) => deferred.push({ action: msg.action, resolve }));
          }
          if (msg && msg.type === 'INJECT_PAGE_HOOK') return { ok: true };
          return { ok: true };
        },
        getURL: (p) => 'chrome-extension://test-id/' + p,
      },
    },
    window: windowStub,
    document: {
      hidden: false,
      readyState: 'loading',
      documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute() { return null; } },
      addEventListener() {},
      removeEventListener() {},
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
  const fireWindowMessage = (data, source) => {
    for (const fn of (windowListeners.message || []).slice()) {
      try { fn({ data, source }); } catch {}
    }
  };
  const armLiveHook = async () => {
    const setGain = deferred.filter((d) => d.action === 'setGain').slice(-1)[0];
    assert.ok(setGain, 'START and SET_GAIN reached the background');
    setGain.resolve({
      ok: true, alive: true, active: true, processing: true, unprocessed: 0, error: '', meter: null,
    });
    // The hook is alive now; cancel the bootstrap activation-retry timer so
    // its START/SET_GAIN round-trips cannot land during fresh-status assertions.
    clearPendingTimers();
    await sleep(20);
    return (windowListeners.message || []).slice(-1)[0];
  };
  const push = (overrides = {}) => ({
    ok: true,
    alive: true,
    active: true,
    processing: true,
    gainDb: 0,
    targetLufs: -16,
    ceilingDb: -1,
    error: '',
    unprocessed: 0,
    meter: { ...METER, at: Date.now() },
    ...overrides,
  });
  return {
    sandbox, storage, deferred, controlCalls, sendMessage, fireWindowMessage,
    armLiveHook, push, windowStub, windowListeners, removedWindowListeners, removedRuntime,
  };
}

test('ISOLATED content script: tn-control-meter updates meter/hookAlive and skips CONTROL_HOOK while fresh', async () => {
  const h = await loadContentDirect();
  const directListener = await h.armLiveHook();
  assert.equal(typeof directListener, 'function', 'direct status listener is armed on a live hook');

  h.fireWindowMessage({ channel: NAV_CHANNEL, type: METER_SIGNAL, result: h.push() }, {});
  await sleep(10);
  const rejectedSource = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(rejectedSource.meter, null, 'message from another window is ignored');

  h.fireWindowMessage({ channel: 'wrong-channel', type: METER_SIGNAL, result: h.push() }, h.windowStub);
  await sleep(10);
  const rejectedChannel = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(rejectedChannel.meter, null, 'message on another channel is ignored');

  const controlBefore = h.controlCalls.length;
  h.fireWindowMessage({ channel: NAV_CHANNEL, type: METER_SIGNAL, result: h.push() }, h.windowStub);
  await sleep(10);
  const status = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(status.hookAlive, true);
  assert.equal(status.processing, true);
  assert.ok(status.meter, 'the direct meter reaches GET_DOCUMENT_STATUS');
  assert.equal(status.meter.shortTermLufs, -14.2);
  assert.equal(status.meter.appliedGainDb, 3.5);
  assert.equal(status.meter.at > 0, true);
  assert.deepEqual(h.controlCalls.length, controlBefore,
    'no CONTROL_HOOK background round-trip while the direct status is fresh');

  const update = h.push({
    meter: { ...METER, shortTermLufs: -11.1, appliedGainDb: -2.25, at: Date.now() },
  });
  h.fireWindowMessage({ channel: NAV_CHANNEL, type: STATUS_SIGNAL, result: update }, h.windowStub);
  await sleep(10);
  const next = await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' });
  assert.equal(next.meter.shortTermLufs, -11.1, 'status signals also refresh the meter');
  assert.equal(next.meter.appliedGainDb, -2.25);
  assert.equal(h.controlCalls.length, controlBefore, 'still no CONTROL_HOOK round-trip');
});

test('ISOLATED content script: exclusion teardown releases the direct message listener', async () => {
  const h = await loadContentDirect();
  const directListener = await h.armLiveHook();
  h.fireWindowMessage({ channel: NAV_CHANNEL, type: METER_SIGNAL, result: h.push() }, h.windowStub);
  await sleep(10);
  assert.ok((await h.sendMessage({ type: 'GET_DOCUMENT_STATUS' })).meter, 'meter arrived before exclusion');

  const reply = await h.sendMessage({ type: 'TOGGLE_CHANGED', siteKey: 'example.com', excluded: true });
  assert.equal(reply.ok, true);
  assert.equal(reply.excluded, true);
  assert.ok(h.removedWindowListeners.some((entry) => entry.t === 'message' && entry.fn === directListener),
    'the direct status listener is removed by teardown');
  assert.equal((h.windowListeners.message || []).includes(directListener), false,
    'no live direct status listener remains');
  assert.ok(h.removedRuntime.length > 0, 'runtime message listener is removed too');
  assert.ok(h.sandbox.__tabNormalizerExclusionCache.hosts.includes('example.com'),
    'exclusion is remembered');
});

const SRC = read('audio/normalizer-worklet.js');
const SR = 48000;
const BLOCK = 128;

function loadProcessor(source = SRC) {
  let Captured = null;
  new Function('sampleRate', 'registerProcessor', 'AudioWorkletProcessor', 'console', source)(
    SR,
    (_name, cls) => { Captured = cls; },
    class {
      constructor() { this.port = { onmessage: null, postMessage: (m) => { this.sent.push(m); } }; this.sent = []; }
    },
    console,
  );
  assert.ok(Captured, 'registerProcessor was called');
  return Captured;
}

function renderStereo(Proc, blocks = 20) {
  const proc = new Proc();
  proc.port.onmessage({ data: { type: 'set-gain-db', gainDb: 0 } });
  const outL = [];
  const outR = [];
  for (let b = 0; b < blocks; b++) {
    const inL = new Float32Array(BLOCK);
    const inR = new Float32Array(BLOCK);
    const oL = new Float32Array(BLOCK);
    const oR = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      const idx = b * BLOCK + i;
      inL[i] = 0.5 * Math.sin(2 * Math.PI * 300 * idx / SR);
      inR[i] = 0.35 * Math.sin(2 * Math.PI * 440 * idx / SR + 0.7);
    }
    proc.process([[inL], [inR]], [[oL], [oR]]);
    outL.push(oL);
    outR.push(oR);
  }
  return { proc, outL, outR };
}

test('worklet: allocates 2 channels at construction, grows on demand, stereo DSP matches a fixed-6 reference bit-for-bit', () => {
  const Proc = loadProcessor();
  const proc = new Proc();
  assert.equal(proc.allocatedChannels, 2, 'starts at 2 channels instead of 6');
  for (const name of ['filtV', 'filtVLev', 'channelBuffers', 'interpZ', 'outInterpZ', 'inInterpZ']) {
    assert.equal(proc[name].length, 2, name + ' starts with 2 slots');
  }

  const N = 5;
  const inputs = Array.from({ length: N }, (_, c) => {
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = 0.05 * (c + 1) * Math.sin(2 * Math.PI * (220 + 60 * c) * i / SR);
    return buf;
  });
  const outputs = Array.from({ length: N }, () => new Float32Array(BLOCK));
  proc.process([inputs], [outputs]);
  assert.equal(proc.allocatedChannels, N, 'process grows allocations to N channels');
  for (const name of ['filtV', 'filtVLev', 'channelBuffers', 'interpZ', 'outInterpZ', 'inInterpZ']) {
    assert.equal(proc[name].length, N, name + ' grew to N slots');
  }
  for (const ch of outputs) assert.ok(Array.from(ch).every(Number.isFinite), 'multichannel output is finite');
  proc.process([[inputs[0], inputs[1]]], [[outputs[0], outputs[1]]]);
  assert.equal(proc.allocatedChannels, N, 'allocations do not shrink on a smaller block');
  proc.resetMeter();
  for (const ch of proc.channelBuffers) assert.ok(Array.from(ch).every((v) => v === 0),
    'resetMeter clears every allocated channel buffer');

  const fixedSix = SRC
    .replace('    this.ensureChannels(2);', '    this.ensureChannels(6);')
    .replace('    this.ensureChannels(Math.max(inCh, outCh));', '    this.ensureChannels(0);');
  assert.notEqual(fixedSix, SRC, 'fixed-6 reference patch applied');
  const dynamic = renderStereo(Proc);
  const reference = renderStereo(loadProcessor(fixedSix));
  assert.equal(dynamic.proc.allocatedChannels, 2, 'stereo render stays at 2 channels');
  assert.equal(reference.proc.allocatedChannels, 6, 'reference render uses 6 channels');
  let compared = 0;
  for (let b = 0; b < dynamic.outL.length; b++) {
    for (let i = 0; i < BLOCK; i++) {
      assert.ok(Object.is(dynamic.outL[b][i], reference.outL[b][i]),
        'left sample ' + (b * BLOCK + i) + ' differs: ' + dynamic.outL[b][i] + ' vs ' + reference.outL[b][i]);
      assert.ok(Object.is(dynamic.outR[b][i], reference.outR[b][i]),
        'right sample ' + (b * BLOCK + i) + ' differs: ' + dynamic.outR[b][i] + ' vs ' + reference.outR[b][i]);
      compared += 2;
    }
  }
  assert.ok(compared > 1000, 'a full synthetic stereo block was compared');
});

function loadBackground(storage) {
  const runtimeListeners = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Object, Array, String, Number, Boolean, Map, Date, Math, Error, URL,
    chrome: {
      storage: {
        local: { get: (...a) => storage.get(...a), set: (...a) => storage.set(...a) },
        onChanged: { addListener: (fn) => storage.onChanged.addListener(fn) },
      },
      runtime: {
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
        sendMessage: async () => ({ ok: true }),
      },
      tabs: {
        query: async () => [],
        get: async () => ({}),
        sendMessage: async () => ({ ok: true }),
        onUpdated: { addListener() {} },
        onRemoved: { addListener() {} },
      },
      scripting: {
        executeScript: async () => [],
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        updateContentScripts: async () => {},
        unregisterContentScripts: async () => {},
      },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.importScripts = () => {
    sandbox.self.TabNormalizerShared = shared;
    sandbox.TabNormalizerShared = shared;
  };
  vm.createContext(sandbox);
  vm.runInContext(read('background.js'), sandbox, { filename: 'background.js' });
  return { sandbox, runtimeListeners };
}

test('background: readSiteRecord serves a per-site record from the cached snapshot and re-reads after invalidation', async () => {
  const storage = createCountedStorage({
    'site:example.com': { enabled: true, gainDb: 5, seq: 1, mirror: true },
  });
  const bg = loadBackground(storage);
  await sleep(30);
  assert.equal(typeof bg.sandbox.readSiteRecord, 'function', 'readSiteRecord is exposed in the sandbox');

  await bg.sandbox.readStorageSnapshot();
  assert.equal(storage.getCalls.length, 1, 'snapshot fetched once');
  assert.equal(storage.getCalls[0], null, 'snapshot uses get(null)');
  await bg.sandbox.readStorageSnapshot();
  assert.equal(storage.getCalls.length, 1, 'repeated snapshot reads reuse the cache');

  const before = storage.getCalls.length;
  const first = await bg.sandbox.readSiteRecord('example.com');
  assert.equal(storage.getCalls.length, before, 'no extra chrome.storage.local.get when the generation is current');
  assert.equal(first.record.gainDb, 5);
  assert.equal(first.record.enabled, true);
  assert.equal(first.fromLegacy, false);

  await storage.set({
    'site:example.com': { enabled: true, gainDb: 8, seq: 2, mirror: true },
  });
  const afterInvalidate = storage.getCalls.length;
  const second = await bg.sandbox.readSiteRecord('example.com');
  assert.equal(storage.getCalls.length, afterInvalidate + 1, 'storage.onChanged invalidates the cached snapshot');
  assert.equal(second.record.gainDb, 8, 'the updated site record is served');
  assert.equal(second.fromLegacy, false);
});
