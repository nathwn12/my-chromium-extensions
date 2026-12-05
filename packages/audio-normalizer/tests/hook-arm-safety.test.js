'use strict';
// Silent behavior regressions for the arm path. Both tests execute the REAL
// source: page-hook.js runs in a MAIN-world VM, and installFrameGate is
// extracted from background.js and run in that same world. No browser, no
// audio device, no playback.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const BG = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + label);
    await sleep(10);
  }
}

function fnSrc(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return '';
  const open = src.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    if (src[j] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(i, j + 1);
    }
  }
  return src.slice(i);
}

function loadStartedHook() {
  const contexts = [];
  let eid = 1;

  class FakeElement {
    constructor() { this._listeners = Object.create(null); }
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
    removeEventListener() {}
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev.type;
      for (const fn of (this._listeners[type] || []).slice()) {
        try { fn.call(this, { type, target: this }); } catch {}
      }
      return true;
    }
    querySelectorAll() { return []; }
  }

  class FakeAudioNode {
    constructor(context) { this._eid = eid++; this.context = context || null; }
    connect(dest) { return dest; }
    disconnect() {}
  }

  class FakeMediaElement extends FakeElement {
    constructor() {
      super();
      this.tagName = 'VIDEO';
      this.src = '';
      this.paused = false;
      this._muted = false;
      this.mutedWrites = [];
      Object.defineProperty(this, 'muted', {
        configurable: true,
        get() { return this._muted; },
        set(value) { this.mutedWrites.push(value); this._muted = value; },
      });
    }
    play() {
      this.dispatchEvent({ type: 'play' });
      this.dispatchEvent({ type: 'playing' });
      return Promise.resolve();
    }
  }

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new FakeAudioNode(this);
      this.audioWorklet = { addModule: async () => {} };
      contexts.push(this);
    }
    addEventListener() {}
    removeEventListener() {}
    async resume() { if (this.state !== 'closed') this.state = 'running'; }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { return new FakeAudioNode(this); }
    createMediaElementSource(el) {
      if (el.__tnSource) throw new DOMException('already captured', 'InvalidStateError');
      const node = new FakeAudioNode(this);
      el.__tnSource = node;
      return node;
    }
  }

  class FakeAudioWorkletNode extends FakeAudioNode {
    constructor(context) {
      super(context);
      this.port = { postMessage() {} };
      this._processorError = null;
    }
    set onprocessorerror(fn) { this._processorError = fn; }
    get onprocessorerror() { return this._processorError; }
  }

  const docEl = {
    _attrs: {
      'data-tab-normalizer-pending': '1',
      'data-tn-worklet-url': WORKLET_URL,
    },
    getAttribute(k) { return Object.hasOwn(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
  };
  const sandbox = {
    window: { addEventListener() {}, removeEventListener() {}, postMessage() {} },
    document: {
      documentElement: docEl,
      visibilityState: 'visible',
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {},
    },
    location: { href: 'https://www.tiktok.com/', hostname: 'www.tiktok.com' },
    Element: FakeElement,
    HTMLMediaElement: FakeMediaElement,
    AudioNode: FakeAudioNode,
    AudioContext: FakeAudioContext,
    OfflineAudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} },
    DOMException, URL: globalThis.URL, console,
    setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return { sandbox, control, contexts, FakeMediaElement };
}

const gateSource = `(${fnSrc(BG, 'installFrameGate')})`;
assert.ok(gateSource.includes('installFrameGate'), 'the real gate function was extracted');

test('re-arm after START keeps __tnHookV6 callable: STOP and teardown still reach the live hook', async () => {
  const w = loadStartedHook();
  await waitFor(() => w.contexts.length > 0, 'the started media session');
  const before = w.sandbox.__tnHookV6;
  assert.equal(typeof before, 'function', 'the hook installed its dispatcher');

  const installFrameGate = vm.runInContext(gateSource, w.sandbox);
  const report = installFrameGate([]);
  assert.equal(report.excluded, false);
  assert.equal(report.hookAlive, true, 'the gate sees a live dispatcher');
  assert.equal(typeof w.sandbox.__tnHookV6, 'function', 'the gate must not delete a live dispatcher');

  vm.runInContext(HOOK, w.sandbox, { filename: 'page-hook.js#rearm' });
  assert.equal(typeof w.sandbox.__tnHookV6, 'function', 'the dispatcher survives re-injection');
  assert.equal(w.sandbox.__tnHookV6, before, 'the second copy early-returned on the connect latch');

  const status = w.sandbox.__tnHookV6('status', {});
  assert.equal(status.alive, true, 'the live hook answers STATUS');
  const gain = w.sandbox.__tnHookV6('setGain', { gainDb: 3 });
  assert.equal(gain.alive, true, 'gain control reaches the live hook after re-arm');
  assert.equal(gain.gainDb, 3, 'and the value is applied');
  const stopped = w.sandbox.__tnHookV6('stop', {});
  assert.equal(stopped.alive, true, 'STOP reaches the live hook after re-arm');
  assert.equal(stopped.active, false);
  const destroyed = w.sandbox.__tnHookV6('destroy', {});
  assert.equal(destroyed.ok, true, 'teardown reaches the live hook after re-arm');
});

test('cold attach still guard-mutes the element while capturing the source', async () => {
  const w = loadStartedHook();
  await waitFor(() => w.contexts.length > 0, 'the started media session');
  const el = new w.FakeMediaElement();
  await el.play();
  await waitFor(() => el.__tnAttached === true, 'the cold attach');
  assert.ok(el.__tnSource, 'a source was captured');
  assert.equal(el.mutedWrites[0], true, 'the guard muted before capture');
  assert.ok(el.mutedWrites.includes(true), 'the mute write happened');
  assert.equal(el.muted, false, 'the pre-guard value was restored after capture');
});