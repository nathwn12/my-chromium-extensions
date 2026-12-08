const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';
function settle(ms = 40) { return new Promise((r) => setTimeout(r, ms)); }

function loadHook(opts = {}) {
  const listeners = [];
  const warns = [];
  const errors = [];
  const hLogs = [];
  const contexts = [];
  const edges = [];
  let nextId = 1;
  let addModuleCalls = 0;
  let resumeCalls = 0;
  let workletNodes = 0;
  let originalConnects = 0;
  let closedConnects = 0;

  function add(target) {
    return (type, fn) => {
      const entry = { target, type, fn };
      if (!listeners.includes(entry)) listeners.push(entry);
      target.__listeners = target.__listeners || {};
      (target.__listeners[type] = target.__listeners[type] || []).push(fn);
    };
  }
  function remove(target) {
    return (type, fn) => {
      const index = listeners.findIndex((e) => e.target === target && e.type === type && e.fn === fn);
      if (index !== -1) listeners.splice(index, 1);
      const held = target.__listeners && target.__listeners[type];
      if (held) target.__listeners[type] = held.filter((f) => f !== fn);
    };
  }
  function fire(target, type) {
    const held = (target.__listeners && target.__listeners[type]) || [];
    for (const fn of held.slice()) {
      try { fn({ type, target }); } catch {}
    }
  }
  const docEl = {
    _attrs: { 'data-tn-worklet-url': WORKLET_URL },
    getAttribute(k) { return Object.hasOwn(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
  };
  const documentStub = {
    documentElement: docEl,
    querySelectorAll: () => [],
    __listeners: {},
  };
  documentStub.addEventListener = add(documentStub);
  documentStub.removeEventListener = remove(documentStub);
  const windowStub = {
    __listeners: {},
    postMessage() {},
  };
  windowStub.addEventListener = add(windowStub);
  windowStub.removeEventListener = remove(windowStub);

  class FakeNode {
    constructor(label) { this._id = nextId++; this.label = label; }
    connect(dest) {
      originalConnects++;
      if ((this.context && this.context.state === 'closed')
        || (dest && dest.context && dest.context.state === 'closed')) closedConnects++;
      edges.push(this.label + '->' + (dest && dest.label ? dest.label : 'dest'));
      return dest;
    }
    disconnect() {}
  }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = { label: 'destination' };
      this.audioWorklet = {
        addModule: async () => {
          addModuleCalls++;
          if (opts.workletFails) throw new Error("Unable to load a worklet's module.");
        },
      };
      contexts.push(this);
    }
    async resume() {
      resumeCalls++;
      if (this.state !== 'closed') this.state = 'running';
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const node = new FakeNode('gain'); node.context = this; return node; }
    createMediaElementSource() {
      const node = new FakeNode('source'); node.context = this; return node;
    }
    addEventListener = add(FakeContext.prototype);
    removeEventListener = remove(FakeContext.prototype);
  }
  FakeContext.prototype.__listeners = {};
  windowStub.AudioContext = FakeContext;
  windowStub.OfflineAudioContext = FakeContext;
  windowStub.webkitAudioContext = undefined;
  class FakeWorkletNode extends FakeNode {
    constructor() { super('worklet'); workletNodes++; this.port = { postMessage() {} }; }
  }
  class FakeMediaElement {
    constructor() { this.tagName = 'VIDEO'; this.src = ''; this.__listeners = {}; }
    addEventListener = add(this);
    removeEventListener = remove(this);
    play() { fire(this, 'play'); return Promise.resolve(); }
    querySelectorAll() { return []; }
  }
  class FakeMutationObserver { observe() {} disconnect() {} }
  const sandbox = {
    window: windowStub,
    document: documentStub,
    location: { href: 'https://www.tiktok.com/live' },
    navigator: opts.navigator,
    Element: FakeMediaElement,
    HTMLMediaElement: FakeMediaElement,
    AudioNode: FakeNode,
    AudioContext: FakeContext,
    OfflineAudioContext: FakeContext,
    AudioWorkletNode: FakeWorkletNode,
    MutationObserver: FakeMutationObserver,
    DOMException,
    URL,
    console: {
      log: (...a) => hLogs.push(a.map(String).join(' ')),
      warn: (...a) => warns.push(a.map(String).join(' ')),
      error: (...a) => errors.push(a.map(String).join(' ')),
    },
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  const start = () => control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return {
    sandbox, contexts, edges, warns, errors, listeners, hLogs,
    start,
    stop: () => control('stop', {}),
    fireDoc: (type) => fire(documentStub, type),
    fireContext: (type) => { for (const c of contexts) fire(c, type); },
    docCount: (type) => listeners.filter((e) => e.target === documentStub && e.type === type).length,
    counts: () => ({ addModuleCalls, resumeCalls, workletNodes, originalConnects, closedConnects }),
    makeContext: () => vm.runInContext('new window.AudioContext()', sandbox),
  };
}

test('worklet failure falls back to bypass once and stops retrying', async () => {
  const h = loadHook({ workletFails: true });
  h.start();
  await settle();
  assert.equal(h.counts().addModuleCalls, 1, 'one addModule attempt');
  assert.equal(h.counts().workletNodes, 0, 'no worklet node is created');
  assert.ok(h.edges.includes('gain->gain'), 'bypass route stays wired');
  assert.equal(h.warns.filter((w) => w.includes('worklet module unavailable')).length, 1, 'one warning');
  assert.equal(h.errors.filter((e) => e.includes('worklet module load failed')).length, 0, 'no console error');
  const second = h.makeContext();
  assert.ok(second, 'a page-owned context can still be created');
  await settle(20);
  assert.equal(h.counts().addModuleCalls, 1, 'no worklet retry on a later context');
  assert.equal(h.counts().workletNodes, 0, 'still no worklet node');
});

test('no context or resume before a user gesture; listeners are one-shot', async () => {
  const h = loadHook({ navigator: { userActivation: { isActive: false, hasBeenActive: false } } });
  h.start();
  await settle();
  assert.equal(h.contexts.length, 0, 'no AudioContext before the gesture');
  assert.equal(h.counts().resumeCalls, 0, 'no resume before the gesture');
  assert.ok(h.docCount('pointerdown') > 0, 'a gesture listener is armed');
  h.fireDoc('pointerdown');
  await settle(60);
  assert.equal(h.contexts.length, 1, 'the gesture creates the context');
  assert.ok(h.counts().resumeCalls > 0, 'the gesture allows a resume');
  h.fireDoc('click');
  assert.equal(h.docCount('click'), 0, 'gesture listeners are removed after firing');
  assert.equal(h.docCount('pointerdown'), 0, 'no pointerdown listener remains');
  h.stop();
  assert.equal(h.docCount('keydown'), 0, 'teardown leaves no gesture listener');
});

test('a closed context is reset and never receives another connect', async () => {
  const h = loadHook();
  h.start();
  await settle();
  assert.equal(h.contexts.length, 1, 'one session context');
  const ctx = h.contexts[0];
  ctx.state = 'closed';
  h.fireContext('statechange');
  await settle();
  const afterClose = h.counts().closedConnects;
  h.start();
  await settle();
  assert.equal(h.counts().closedConnects, afterClose, 'no connect into the closed context');
  assert.equal(h.contexts[0], ctx, 'the closed context object is not reused');
  const closedNode = new h.sandbox.AudioNode('closed');
  closedNode.context = { state: 'closed' };
  h.sandbox.AudioNode.prototype.connect.call(closedNode, { label: 'dest' });
  assert.equal(h.counts().closedConnects, afterClose, 'patchConnect skips closed-context nodes');
});
