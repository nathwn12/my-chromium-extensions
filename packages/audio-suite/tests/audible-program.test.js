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
  const ioCallbacks = [];
  const add = (target) => (type, fn) => listeners.push({ target, type, fn });
  const remove = (target) => (type, fn) => {
    const i = listeners.findIndex((e) => e.target === target && e.type === type && e.fn === fn);
    if (i >= 0) listeners.splice(i, 1);
  };
  class FakeMedia {
    constructor(tag) {
      this.tagName = tag || 'VIDEO'; this.muted = false; this.volume = 1; this.paused = true;
      this.addEventListener = add(this); this.removeEventListener = remove(this);
      medias.push(this);
    }
    dispatch(type) { for (const e of listeners.filter((x) => x.target === this && x.type === type).slice()) e.fn.call(this, { type }); }
    play() { this.paused = false; this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); }
    end() { this.paused = true; this.dispatch('pause'); this.dispatch('ended'); }
    querySelectorAll() { return []; }
  }
  class FakeNode {
    constructor() { this.connectedTo = new Set(); }
    connect(dest) { if (dest) this.connectedTo.add(dest); }
    disconnect(dest) {
      if (!dest) this.connectedTo.clear();
      else this.connectedTo.delete(dest);
    }
  }
  class FakeContext {
    constructor() {
      this.state = 'running'; this.sampleRate = 48000; this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      this.addEventListener = add(this); this.removeEventListener = remove(this);
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const n = new FakeNode(); n.context = this; return n; }
    createMediaElementSource(el) { const n = new FakeNode(); n.element = el; return n; }
  }
  class FakeWorkletNode {
    constructor() {
      this.port = { postMessage: (m) => { if (m && m.type === 'reset-program') resets.push(m); } };
    }
    connect() {} disconnect() {}
    set onprocessorerror(v) {} get onprocessorerror() { return null; }
  }
  class FakeIntersectionObserver {
    constructor(cb) { this.cb = cb; ioCallbacks.push(cb); }
    observe() {} disconnect() {}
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
    window: windowStub, document: documentStub, location: { href: 'https://example.com/' },
    Element: FakeMedia, HTMLMediaElement: FakeMedia, AudioNode: FakeNode,
    AudioContext: FakeContext, OfflineAudioContext: FakeContext, AudioWorkletNode: FakeWorkletNode,
    IntersectionObserver: FakeIntersectionObserver,
    MutationObserver: class { observe() {} disconnect() {} }, DOMException: Error, URL, console,
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); if (h.unref) h.unref(); return h; },
    clearTimeout: (h) => clearTimeout(h), setInterval: () => 0, clearInterval: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox, { filename: 'page-hook.js' });
  const control = (a, p) => sandbox.__tnHookV6(a, p || {});
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return {
    medias, resets, control, Media: FakeMedia,
    fireVisibility(el, isIntersecting) {
      for (const cb of ioCallbacks) cb([{ target: el, isIntersecting }]);
    },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test('a muted preview alone never mints a program reset and never enters the shared input', async () => {
  const hook = loadHook();
  await settle(80);
  const preview = new hook.Media('VIDEO');
  preview.muted = true;
  await preview.play();
  await settle(300);
  assert.equal(hook.resets.length, 0, 'a muted preview does not drive program resets');
  const source = preview.__tnSource;
  assert.ok(source, 'the preview element was captured');
  assert.equal(source.connectedTo.size, 0, 'the muted preview is gated out of the shared input');
});

test('an audible program takes over immediately from a muted preview', async () => {
  const hook = loadHook();
  await settle(80);
  const preview = new hook.Media('VIDEO');
  preview.muted = true;
  await preview.play();
  await settle(80);
  assert.equal(hook.resets.length, 0, 'the muted preview minted nothing before the audible program starts');
  const main = new hook.Media('VIDEO');
  await main.play();
  await settle(80);
  assert.equal(hook.resets.length, 1, 'the audible program mints its reset at once, not after a switch debounce');
  assert.ok(main.__tnSource && main.__tnSource.connectedTo.size > 0, 'the audible program feeds the shared input');
});

test('a muted preview overlapping an audible program does not steal or reset it; unmuting takes over', async () => {
  const hook = loadHook();
  await settle(80);
  const main = new hook.Media('VIDEO');
  await main.play();
  await settle(120);
  const afterMain = hook.resets.length;
  assert.ok(afterMain >= 1, 'the audible program resets once');
  const preview = new hook.Media('VIDEO');
  preview.muted = true;
  await preview.play();
  await settle(300);
  assert.equal(hook.resets.length, afterMain, 'the muted preview does not reset the audible program window');

  preview.muted = false;
  preview.dispatch('volumechange');
  await settle(300);
  assert.ok(hook.resets.length > afterMain, 'unmuting the preview makes it the audible program');
});

test('muting feeds the gate: a captured element leaves the shared input while muted and returns on unmute', async () => {
  const hook = loadHook();
  await settle(80);
  const el = new hook.Media('VIDEO');
  await el.play();
  await settle(200);
  const source = el.__tnSource;
  assert.ok(source && source.connectedTo.size > 0, 'the audible element feeds the shared input');

  el.muted = true;
  el.dispatch('volumechange');
  await settle(60);
  assert.equal(source.connectedTo.size, 0, 'muted element is gated out of the shared input');

  el.muted = false;
  el.dispatch('volumechange');
  await settle(60);
  assert.ok(source.connectedTo.size > 0, 'unmuted element returns to the shared input');
});

test('an offscreen element leaves the shared input until it intersects again', async () => {
  const hook = loadHook();
  await settle(80);
  const el = new hook.Media('VIDEO');
  await el.play();
  await settle(200);
  const source = el.__tnSource;
  assert.ok(source && source.connectedTo.size > 0, 'the onscreen element feeds the shared input');

  hook.fireVisibility(el, false);
  await settle(60);
  assert.equal(source.connectedTo.size, 0, 'the offscreen element is gated out of the shared input');

  hook.fireVisibility(el, true);
  await settle(120);
  assert.ok(source.connectedTo.size > 0, 'the element returns to the shared input when visible again');
});

function wrapper(id) {
  return { id, dataset: {}, parentElement: null, getAttribute: () => null };
}

test('URL-unchanged switch: the same node recycled into a new feed item mints a reset', async () => {
  const hook = loadHook();
  await settle(80);
  const el = new hook.Media('VIDEO');
  el.src = 'blob:https://example.com/feed';
  el.currentSrc = el.src;
  el.duration = 30;
  el.parentElement = wrapper('item-1');
  await el.play();
  await settle(120);
  hook.fireVisibility(el, true);
  await settle(120);
  const baseline = hook.resets.length;
  assert.ok(baseline >= 1, 'the first item minted a reset');

  el.parentElement = wrapper('item-2');
  hook.fireVisibility(el, true);
  await settle(120);
  assert.equal(hook.resets.length, baseline + 1,
    'a new feed-item ancestor at the same URL is a new program');
});

test('same fingerprint continuity: progress and re-visibility do not mint a reset', async () => {
  const hook = loadHook();
  await settle(80);
  const el = new hook.Media('VIDEO');
  el.src = 'blob:https://example.com/watch';
  el.currentSrc = el.src;
  el.duration = 600;
  el.parentElement = wrapper('player');
  await el.play();
  await settle(120);
  hook.fireVisibility(el, true);
  await settle(120);
  const baseline = hook.resets.length;
  assert.ok(baseline >= 1, 'the first program minted a reset');

  el.currentTime = 42;
  el.dispatch('timeupdate');
  hook.fireVisibility(el, true);
  await settle(120);
  assert.equal(hook.resets.length, baseline,
    'the same program continuing (navigation/progress) keeps its measurement state');
});

test('same-node src change mints a reset for the new source', async () => {
  const hook = loadHook();
  await settle(80);
  const el = new hook.Media('VIDEO');
  el.src = 'blob:https://example.com/feed';
  el.currentSrc = el.src;
  el.duration = 30;
  el.parentElement = wrapper('item-1');
  await el.play();
  await settle(120);
  const baseline = hook.resets.length;
  assert.ok(baseline >= 1, 'the first source minted a reset');

  el.src = 'blob:https://example.com/feed-2';
  el.currentSrc = el.src;
  el.dispatch('loadstart');
  await settle(120);
  assert.ok(hook.resets.length > baseline, 'a currentSrc change on the same node is a new program');
});
