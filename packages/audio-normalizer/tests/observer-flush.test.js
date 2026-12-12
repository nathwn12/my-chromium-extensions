const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HOOK_PATH = process.env.PAGE_HOOK_PATH || path.join(ROOT, 'page-hook.js');
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function loadHook() {
  const src = fs.readFileSync(HOOK_PATH, 'utf8');
  const windowListeners = {};
  const scheduled = []; // { delay } for every setTimeout after load
  const observedRoots = [];
  let observerCallback = null;

  const stats = { starCalls: 0, avCalls: 0 };

  class FakeElement {
    constructor() {
      this._tnListeners = Object.create(null);
      this.shadowRoot = null;
      this._descCount = 200;
    }
    addEventListener(t, fn) { (this._tnListeners[t] = this._tnListeners[t] || []).push(fn); }
    removeEventListener() {}
    querySelectorAll(sel) {
      if (sel === '*') {
        stats.starCalls++;
        const out = new Array(this._descCount);
        for (let i = 0; i < this._descCount; i++) out[i] = { shadowRoot: null };
        return out;
      }
      stats.avCalls++;
      return [];
    }
  }
  class FakeMediaElement extends FakeElement {
    constructor() { super(); this.muted = false; this.src = ''; this.tagName = 'VIDEO'; }
    play() { return Promise.resolve(); }
  }
  class FakeAudioNode {
    connect() {}
    disconnect() {}
  }
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const n = new FakeAudioNode(); n.context = this; return n; }
    createMediaElementSource() {
      FakeAudioContext.createCalls++;
      if (FakeAudioContext.throwInvalidState) throw new DOMException('already connected', 'InvalidStateError');
      return { connect() {}, disconnect() {} };
    }
    addEventListener() {}
    removeEventListener() {}
  }
  class FakeWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    connect() {}
    disconnect() {}
  }
  class FakeMutationObserver {
    constructor(cb) { observerCallback = cb; }
    observe(root) { observedRoots.push(root); }
    disconnect() {}
  }
  const docEl = {
    _attrs: {
      'data-tab-normalizer-pending': '1',
      'data-tn-worklet-url': 'chrome-extension://test-id/audio/normalizer-worklet.js',
    },
    getAttribute(k) { return Object.hasOwn(this._attrs, k) ? this._attrs[k] : null; },
    removeAttribute(k) { delete this._attrs[k]; },
  };
  const sandbox = {
    window: {
      addEventListener() {}, removeEventListener() {}, postMessage() {},
      AudioContext: FakeAudioContext, OfflineAudioContext: FakeAudioContext,
      webkitAudioContext: undefined,
    },
    document: {
      documentElement: docEl,
      querySelectorAll() { return []; },
      addEventListener() {}, removeEventListener() {},
    },
    location: { href: 'https://example.com/' },
    Element: FakeElement, HTMLMediaElement: FakeMediaElement,
    AudioNode: FakeAudioNode, AudioContext: FakeAudioContext,
    OfflineAudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode,
    MutationObserver: FakeMutationObserver, DOMException, URL,
    console, setTimeout: (fn, ms, ...a) => { scheduled.push({ delay: ms }); return setTimeout(fn, ms, ...a); }, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'page-hook.js' });
  if (typeof sandbox.__tnHookV6 === 'function') {
    sandbox.__tnHookV6('start', {
      gainDb: 0,
      workletUrl: 'chrome-extension://test-id/audio/normalizer-worklet.js',
    });
  }
  FakeAudioContext.throwInvalidState = false;
  FakeAudioContext.createCalls = 0;
  return {
    stats, scheduled, observedRoots, FakeElement, FakeMediaElement,
    setThrowInvalidState(v) { FakeAudioContext.throwInvalidState = v; },
    createCalls: () => FakeAudioContext.createCalls,
    control: (action, payload) => sandbox.__tnHookV6(action, payload || {}),
    fireMutations: (mutations) => { if (observerCallback) observerCallback(mutations); },
  };
}

test('a 200-descendant subtree never triggers querySelectorAll("*")', async () => {
  const h = loadHook();
  await sleep(150);
  const before = h.stats.starCalls;
  const added = new h.FakeElement();
  const removed = new h.FakeElement();
  h.fireMutations([{ addedNodes: [added], removedNodes: [removed] }]);
  await sleep(300);
  assert.equal(h.stats.starCalls, before, 'flush must not blanket-walk descendants with querySelectorAll("*")');
  assert.ok(h.stats.avCalls >= 2, 'bounded audio/video lookups still run on added and removed nodes');
});

test('the direct shadowRoot check is kept (O(1), no descendant sweep)', async () => {
  const h = loadHook();
  await sleep(150);
  const host = new h.FakeElement();
  const root = { querySelectorAll() { return []; } };
  host.shadowRoot = root;
  h.fireMutations([{ addedNodes: [host], removedNodes: [] }]);
  await sleep(300);
  assert.ok(h.observedRoots.includes(root), 'an added host with its own open root is still observed directly');
});

test('a 500-mutation burst drains within a bounded time with none lost', async () => {
  const h = loadHook();
  const N = 500;
  const mutations = [];
  for (let i = 0; i < N; i++) {
    mutations.push({ addedNodes: [new h.FakeElement()], removedNodes: [new h.FakeElement()] });
  }
  const mark = h.scheduled.length;
  const t0 = Date.now();
  h.fireMutations(mutations);
  const BOUND_MS = 1500;
  let elapsed = 0;
  for (;;) {
    await sleep(20);
    elapsed = Date.now() - t0;
    if (h.stats.avCalls >= N * 2) break;
    assert.ok(elapsed < BOUND_MS, `burst did not drain within ${BOUND_MS} ms (saw ${h.stats.avCalls}/500*2 lookups)`);
  }
  assert.equal(h.stats.avCalls, N * 2, 'every mutation processed exactly once across flushes (none dropped)');
  const requeued = h.scheduled.slice(mark).filter((t) => t.delay === 0);
  assert.ok(requeued.length > 0, 'the remainder is carried to a follow-up tick (capped flush, no unbounded sync loop)');
});

test('lifetime latch: src change on a genuinely page-owned element attempts no recapture', async () => {
  const h = loadHook();
  await sleep(150);
  const el = new h.FakeMediaElement();
  el.src = 'https://example.com/a.mp4';
  h.setThrowInvalidState(true);
  h.fireMutations([{ type: 'attributes', target: el, attributeName: 'src', addedNodes: [], removedNodes: [] }]);
  await sleep(250);
  assert.equal(el.__tnWebAudio, true, 'marked page-owned');
  const before = h.createCalls();
  el.src = 'https://example.com/b.mp4';
  h.fireMutations([{ type: 'attributes', target: el, attributeName: 'src', addedNodes: [], removedNodes: [] }]);
  await sleep(250);
  assert.equal(h.createCalls(), before, 'no doomed recapture attempt after src change');
  assert.notEqual(el.__tnAttached, true, 'still unattached');
  assert.equal(el.muted, false, 'never muted by a doomed attempt');
  const st = h.control('status', {});
  assert.equal(st.reasons.pageOwned, 1, 'still reported page-owned while present');
});

test('lifetime latch: removal prunes status, reinsertion re-marks without recapture', async () => {
  const h = loadHook();
  await sleep(150);
  const el = new h.FakeMediaElement();
  el.src = 'https://example.com/a.mp4';
  h.setThrowInvalidState(true);
  h.fireMutations([{ type: 'attributes', target: el, attributeName: 'src', addedNodes: [], removedNodes: [] }]);
  await sleep(250);
  assert.equal(el.__tnWebAudio, true, 'marked page-owned');
  const before = h.createCalls();
  h.fireMutations([{ type: 'childList', addedNodes: [], removedNodes: [el] }]);
  await sleep(200);
  assert.equal(h.control('status', {}).unprocessed, 0, 'removed element leaves the unprocessed count');
  h.fireMutations([{ type: 'childList', addedNodes: [el], removedNodes: [] }]);
  await sleep(250);
  assert.equal(h.createCalls(), before, 'reinsertion attempts no recapture of a latched element');
  assert.notEqual(el.__tnAttached, true, 'still unattached after reinsertion');
  assert.equal(el.__tnWebAudio, true, 'lifetime latch itself is never cleared');
  assert.equal(h.control('status', {}).reasons.pageOwned, 1, 'present again means reported again');
});
test('mutation bursts: repeated class records on one root scan its subtree once per flush', async () => {
  const h = loadHook();
  await sleep(150);
  const root = new h.FakeElement();
  const before = h.stats.avCalls;
  const mutations = [];
  for (let i = 0; i < 50; i++) mutations.push({ type: 'attributes', target: root, attributeName: 'class', addedNodes: [], removedNodes: [] });
  h.fireMutations(mutations);
  await sleep(400);
  const scans = h.stats.avCalls - before;
  assert.ok(scans <= 2, 'one subtree scan per flush for a repeated root, got ' + scans + ' scans for 50 class records');
});

test('bounded retention: a removed CORS-blocked element leaves status counts', async () => {
  const h = loadHook();
  await sleep(150);
  const el = new h.FakeMediaElement();
  el.src = 'https://cdn.example.net/clip.mp4';
  h.fireMutations([{ type: 'attributes', target: el, attributeName: 'src', addedNodes: [], removedNodes: [] }]);
  await sleep(250);
  let st = h.control('status', {});
  assert.equal(st.unprocessed, 1, 'blocked element counted while present');
  assert.equal(st.reasons.corsPreflight, 1, 'cors reason counted');
  h.fireMutations([{ type: 'childList', addedNodes: [], removedNodes: [el] }]);
  await sleep(200);
  st = h.control('status', {});
  assert.equal(st.unprocessed, 0, 'removed element no longer counted');
  assert.equal(st.reasons.corsPreflight, 0, 'cors reason pruned on removal');
});

test('shadow detach: removing a host detaches media in nested open shadow roots', async () => {
  const h = loadHook();
  await sleep(150);
  const innerMedia = new h.FakeMediaElement();
  innerMedia.src = 'https://example.com/inner.mp4';
  const innerRoot = { querySelectorAll(sel) { return sel === 'audio, video' ? [innerMedia] : []; } };
  const innerHost = new h.FakeElement();
  innerHost.shadowRoot = innerRoot;
  const outerMedia = new h.FakeMediaElement();
  outerMedia.src = 'https://example.com/outer.mp4';
  const outerRoot = {
    querySelectorAll(sel) {
      if (sel === 'audio, video') return [outerMedia];
      if (sel === '*') return [innerHost];
      return [];
    },
  };
  const host = new h.FakeElement();
  host.shadowRoot = outerRoot;
  h.fireMutations([{ type: 'childList', addedNodes: [host], removedNodes: [] }]);
  await sleep(350);
  assert.equal(outerMedia.__tnAttached, true, 'outer shadow media attached while host present');
  assert.equal(innerMedia.__tnAttached, true, 'nested shadow media attached while host present');
  h.fireMutations([{ type: 'childList', addedNodes: [], removedNodes: [host] }]);
  await sleep(250);
  assert.notEqual(outerMedia.__tnAttached, true, 'outer shadow media detached on host removal');
  assert.notEqual(innerMedia.__tnAttached, true, 'nested shadow media detached on host removal');
});

test('shadow rescan bound: an already-observed root is not re-walked', async () => {
  const h = loadHook();
  await sleep(150);
  let starCalls = 0;
  const root = {
    querySelectorAll(sel) {
      if (sel === '*') starCalls++;
      return [];
    },
  };
  const host = new h.FakeElement();
  host.shadowRoot = root;
  h.fireMutations([{ type: 'childList', addedNodes: [host], removedNodes: [] }]);
  await sleep(300);
  const afterFirst = starCalls;
  h.fireMutations([{ type: 'childList', addedNodes: [host], removedNodes: [] }]);
  await sleep(300);
  assert.equal(starCalls, afterFirst, 'second sighting of an observed root costs no descendant walk');
});
