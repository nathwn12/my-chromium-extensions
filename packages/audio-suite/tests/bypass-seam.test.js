'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8').replace(/\r\n/g, '\n');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function workIds(h) { return new Set(h.worklets.map((w) => w._eid)); }

function isRouted(edges, ids) {
  let into = false;
  let out = false;
  for (const k of edges) {
    const [a, b] = k.split('->').map(Number);
    if (ids.has(b)) into = true;
    if (ids.has(a)) out = true;
  }
  return into && out;
}

function isUnity(edges, ids) {
  const outputs = new Set();
  for (const k of edges) {
    const [a, b] = k.split('->').map(Number);
    if (b === 99999) outputs.add(a);
  }
  for (const k of edges) {
    const [a, b] = k.split('->').map(Number);
    if (outputs.has(b) && !ids.has(a)) return true;
  }
  return false;
}

function loadHook() {
  const edges = new Set();
  const worklets = [];
  const contexts = [];
  const listeners = [];
  let eid = 1;
  const edgeKey = (a, b) => a._eid + '->' + b._eid;
  const add = (target) => (type, fn) => { listeners.push({ target, type, fn }); };
  const remove = (target) => (type, fn) => {
    const i = listeners.findIndex((e) => e.target === target && e.type === type && e.fn === fn);
    if (i !== -1) listeners.splice(i, 1);
  };

  class FakeMediaElement {
    constructor() { this.muted = false; this.src = ''; this.tagName = 'VIDEO'; }
    addEventListener(type, fn) { add(this)(type, fn); }
    removeEventListener(type, fn) { remove(this)(type, fn); }
    dispatch(type) {
      for (const e of listeners.filter((x) => x.target === this && x.type === type).slice()) {
        try { e.fn.call(this, { type, target: this }); } catch {}
      }
    }
    play() { this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); }
    querySelectorAll() { return []; }
  }
  class FakeNode {
    constructor() { this._eid = eid++; }
    connect(dest) { if (dest) edges.add(edgeKey(this, dest)); return undefined; }
    disconnect(dest) {
      if (!dest) {
        for (const k of [...edges]) if (k.startsWith(this._eid + '->')) edges.delete(k);
      } else edges.delete(edgeKey(this, dest));
    }
  }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = { _eid: 99999 };
      this.audioWorklet = { addModule: async () => {} };
      contexts.push(this);
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const n = new FakeNode(); n.context = this; return n; }
    createMediaElementSource() { return new FakeNode(); }
    addEventListener(type, fn) { add(this)(type, fn); }
    removeEventListener(type, fn) { remove(this)(type, fn); }
  }
  class FakeWorklet {
    constructor() {
      this._eid = eid++;
      this.messages = [];
      this.port = { postMessage: (m) => { this.messages.push(m); } };
      this._ope = null;
      worklets.push(this);
    }
    connect(dest) { if (dest) edges.add(edgeKey(this, dest)); }
    disconnect(dest) {
      if (!dest) {
        for (const k of [...edges]) if (k.startsWith(this._eid + '->')) edges.delete(k);
      } else edges.delete(edgeKey(this, dest));
    }
    set onprocessorerror(v) { this._ope = v; }
    get onprocessorerror() { return this._ope; }
  }

  const media = new FakeMediaElement();
  const docEl = {
    _attrs: { 'data-tn-worklet-url': 'chrome-extension://test-id/audio/normalizer-worklet.js' },
    getAttribute(k) { return Object.hasOwn(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
  };
  const documentStub = {
    documentElement: docEl,
    querySelectorAll: () => [media],
    addEventListener: add('document'),
    removeEventListener: remove('document'),
  };
  const windowStub = {
    addEventListener: add('window'),
    removeEventListener: remove('window'),
    postMessage() {},
    AudioContext: FakeContext,
    OfflineAudioContext: FakeContext,
    webkitAudioContext: undefined,
  };
  const sandbox = {
    window: windowStub,
    document: documentStub,
    location: { href: 'https://example.com/' },
    Element: FakeMediaElement,
    HTMLMediaElement: FakeMediaElement,
    AudioNode: FakeNode,
    AudioContext: FakeContext,
    OfflineAudioContext: FakeContext,
    AudioWorkletNode: FakeWorklet,
    MutationObserver: class { observe() {} disconnect() {} },
    DOMException,
    URL,
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  control('start', { gainDb: 0, workletUrl: 'chrome-extension://test-id/audio/normalizer-worklet.js' });
  return { control, stop: () => control('stop', {}), worklets, edges, contexts, media };
}

async function waitFor(cond, label) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 10000) throw new Error('timed out waiting for ' + label);
    await sleep(10);
  }
}

test('bypass seam: worklet trim ramps to unity before the route cut', async () => {
  const h = loadHook();
  await waitFor(() => h.worklets.length > 0, 'worklet creation');
  await h.media.play();
  await waitFor(() => isRouted(h.edges, workIds(h)), 'worklet route');
  const w = h.worklets[h.worklets.length - 1];

  h.control('setGain', { gainDb: -12 });
  assert.ok(w.messages.some((m) => m && m.type === 'set-gain-db' && m.gainDb === -12),
    'nonzero trim reaches the worklet before bypass');
  const zerosBefore = w.messages.filter((m) => m && m.type === 'set-gain-db' && m.gainDb === 0).length;

  h.stop();

  assert.ok(w.messages.filter((m) => m && m.type === 'set-gain-db' && m.gainDb === 0).length > zerosBefore,
    'bypass posts a ramp of the worklet trim to 0 dB');
  assert.equal(isRouted(h.edges, workIds(h)), true,
    'the worklet route stays warm while the trim ramps down');
  assert.equal(isUnity(h.edges, workIds(h)), false,
    'the unity route is not cut in before the ramp settles');
  assert.ok(h.contexts.every((c) => c.state !== 'closed'),
    'the bypass keeps the context open during the ramp');

  await sleep(150);
  assert.equal(isRouted(h.edges, workIds(h)), false,
    'the worklet route is cut after the ramp settles');
  assert.equal(isUnity(h.edges, workIds(h)), true,
    'the unity route carries audio after the ramp settles');
  assert.ok(h.contexts.every((c) => c.state !== 'closed'),
    'the warm unity bypass keeps the context open');
});
