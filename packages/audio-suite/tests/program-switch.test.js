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
  const resets = [];
  const medias = [];
  const add = (target) => (type, fn) => listeners.push({ target, type, fn });
  const remove = (target) => (type, fn) => {
    const i = listeners.findIndex((e) => e.target === target && e.type === type && e.fn === fn);
    if (i >= 0) listeners.splice(i, 1);
  };
  class FakeMedia {
    constructor(tag) {
      this.tagName = tag || 'VIDEO'; this.muted = false; this.paused = false;
      this.addEventListener = add(this); this.removeEventListener = remove(this);
      medias.push(this);
    }
    dispatch(type) { for (const e of listeners.filter((x) => x.target === this && x.type === type).slice()) e.fn.call(this, { type }); }
    play() { this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); }
    end() { this.paused = true; this.dispatch('pause'); this.dispatch('ended'); }
    querySelectorAll() { return []; }
  }
  class FakeNode { connect() {} disconnect() {} }
  class FakeContext {
    constructor() {
      this.state = 'running'; this.sampleRate = 48000; this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      this.addEventListener = add(this); this.removeEventListener = remove(this);
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const n = new FakeNode(); n.context = this; return n; }
    createMediaElementSource() { return new FakeNode(); }
  }
  class FakeWorkletNode {
    constructor() {
      this.port = { postMessage: (m) => { if (m && m.type === 'reset-program') resets.push(m); } };
    }
    connect() {} disconnect() {}
    set onprocessorerror(v) {} get onprocessorerror() { return null; }
  }
  const documentStub = {
    documentElement: { getAttribute: () => WORKLET_URL, setAttribute() {}, removeAttribute() {} },
    querySelectorAll: () => medias.slice(),
    addEventListener: add('document'), removeEventListener: remove('document'),
  };
  const windowStub = {
    addEventListener: add('window'), removeEventListener: remove('window'), postMessage() {},
    AudioContext: FakeContext, OfflineAudioContext: FakeContext,
  };
  const sandbox = {
    window: windowStub, document: documentStub, location: { href: 'https://example.com/watch' },
    Element: FakeMedia, HTMLMediaElement: FakeMedia, AudioNode: FakeNode,
    AudioContext: FakeContext, OfflineAudioContext: FakeContext, AudioWorkletNode: FakeWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} }, DOMException: Error, URL, console,
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); if (h.unref) h.unref(); return h; },
    clearTimeout: (h) => clearTimeout(h), setInterval: () => 0, clearInterval: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox, { filename: 'page-hook.js' });
  const control = (a, p) => sandbox.__tnHookV6(a, p || {});
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return { medias, resets, control, Media: FakeMedia };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test('alternating program play events do not reset the 30 s window on every switch', async () => {
  const hook = loadHook();
  await settle(100);
  const a = new hook.Media('VIDEO');
  const b = new hook.Media('VIDEO');
  await a.play();
  await settle(60);
  const afterFirst = hook.resets.length;
  assert.ok(afterFirst >= 1, 'the first program resets the measurement window');

  await b.play();
  await settle(80);
  assert.equal(hook.resets.length, afterFirst,
    'a second program playing alongside the first does not reset the window');

  a.end();
  await settle(400);
  assert.equal(hook.resets.length, afterFirst + 1,
    'one reset is emitted once the last overlapping program ends');

  b.end();
  await settle(60);
  const beforeThird = hook.resets.length;
  const c = new hook.Media('VIDEO');
  await c.play();
  await settle(100);
  assert.ok(hook.resets.length > beforeThird, 'a later standalone program resets again');
});
