'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';

function loadHook() {
  const listeners = [];
  const contexts = [];
  const timers = [];
  const add = (target) => (type, fn) => listeners.push({ target, type, fn });
  const remove = (target) => (type, fn) => {
    const i = listeners.findIndex((e) => e.target === target && e.type === type && e.fn === fn);
    if (i >= 0) listeners.splice(i, 1);
  };
  class FakeMedia {
    constructor() { this.tagName = 'VIDEO'; this.muted = false; this.paused = false; this.addEventListener = add(this); this.removeEventListener = remove(this); }
    dispatch(type) { for (const e of listeners.filter((x) => x.target === this && x.type === type).slice()) e.fn.call(this, { type }); }
    play() { this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); }
    querySelectorAll() { return []; }
  }
  class FakeNode { connect() { return undefined; } disconnect() {} }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      this.resumeCalls = 0;
      this.addEventListener = add(this);
      this.removeEventListener = remove(this);
      contexts.push(this);
    }
    async resume() { this.resumeCalls += 1; }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const n = new FakeNode(); n.context = this; return n; }
    createMediaElementSource() { return new FakeNode(); }
    changeTo(state) { this.state = state; for (const e of listeners.filter((x) => x.target === this && x.type === 'statechange').slice()) e.fn({ type: 'statechange' }); }
  }
  class FakeWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    connect() {} disconnect() {}
    set onprocessorerror(v) {} get onprocessorerror() { return null; }
  }
  const media = new FakeMedia();
  const documentStub = {
    documentElement: {
      getAttribute: () => WORKLET_URL,
      setAttribute() {},
      removeAttribute() {},
    },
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
  };
  const sandbox = {
    window: windowStub, document: documentStub, location: { href: 'https://example.com/watch' },
    Element: FakeMedia, HTMLMediaElement: FakeMedia, AudioNode: FakeNode,
    AudioContext: FakeContext, OfflineAudioContext: FakeContext, AudioWorkletNode: FakeWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} },
    DOMException: Error, URL, console,
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push(id); const h = setTimeout(() => { const i = timers.indexOf(id); if (i >= 0) timers.splice(i, 1); try { fn(); } catch {} }, ms); if (h.unref) h.unref(); return id; },
    clearTimeout: (id) => { const i = timers.indexOf(id); if (i >= 0) timers.splice(i, 1); clearTimeout(id); },
    setInterval: () => 0, clearInterval: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return { contexts, control, timers, media };
}

async function settle(ms) { await new Promise((r) => setTimeout(r, ms)); }

test('interrupted AudioContext sets a visible error, arms recovery, and clears on running', async () => {
  const hook = loadHook();
  await settle(80);
  assert.ok(hook.contexts.length >= 1, 'a media session context exists');
  const context = hook.contexts[0];
  context.changeTo('interrupted');
  await settle(30);
  const status = hook.control('status', {});
  assert.ok(/interrupt/i.test(status.error || ''), 'the popup sees the interruption: ' + status.error);
  assert.ok(context.resumeCalls > 0, 'recovery attempts a resume');

  context.changeTo('running');
  await settle(30);
  assert.equal(hook.control('status', {}).error, '', 'the error clears when audio resumes');
});
