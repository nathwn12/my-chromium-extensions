'use strict';
// Item-boundary detection on a scroll feed: TikTok reuses one <video> and never
// changes its MediaSource blob URL, so the only available signals are a rewind
// to ~0 s after progress, an emptied element, and a src attribute change. Each
// must mint exactly one reset-program for the new item.
// Silent: page-hook.js runs in a VM, no browser, no audio device, no playback.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8').replace(/\r\n/g, '\n');
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadHook() {
  const resets = [];
  let observerCallback = null;
  class FakeElement {
    constructor() {
      this._listeners = Object.create(null);
      this.tagName = 'VIDEO';
      this.muted = false;
      this.src = '';
      this.currentSrc = '';
      this.currentTime = 0;
      this.paused = false;
    }
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
    removeEventListener() {}
    dispatch(type, init) {
      for (const fn of (this._listeners[type] || []).slice()) {
        try { fn.call(this, { type, target: this, ...(init || {}) }); } catch {}
      }
    }
    play() { this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); }
    querySelectorAll() { return []; }
  }
  class FakeNode {
    constructor() { this.context = null; }
    connect() { return undefined; }
    disconnect() {}
  }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new FakeNode();
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const node = new FakeNode(); node.context = this; return node; }
    createMediaElementSource() { const node = new FakeNode(); node.context = this; return node; }
    addEventListener() {}
    removeEventListener() {}
  }
  class FakeWorkletNode {
    constructor() {
      this.port = {
        postMessage: (message) => {
          if (message && message.type === 'reset-program') resets.push(message);
        },
      };
    }
    connect() {}
    disconnect() {}
    set onprocessorerror(v) {}
    get onprocessorerror() { return null; }
  }
  const docEl = { getAttribute: () => WORKLET_URL, setAttribute() {}, removeAttribute() {} };
  const sandbox = {
    window: {
      addEventListener() {}, removeEventListener() {}, postMessage() {},
      AudioContext: FakeContext, OfflineAudioContext: FakeContext,
    },
    document: {
      documentElement: docEl,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    },
    location: { href: 'https://www.tiktok.com/foryou', origin: 'https://www.tiktok.com' },
    Element: FakeElement,
    HTMLMediaElement: FakeElement,
    AudioNode: FakeNode,
    AudioContext: FakeContext,
    OfflineAudioContext: FakeContext,
    AudioWorkletNode: FakeWorkletNode,
    MutationObserver: class {
      constructor(cb) { observerCallback = cb; }
      observe() {}
      disconnect() {}
    },
    IntersectionObserver: class { observe() {} disconnect() {} },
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
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return {
    control,
    resets,
    FakeElement,
    mutations: (list) => { if (observerCallback) observerCallback(list); },
  };
}

async function startedElement(h) {
  const el = new h.FakeElement();
  el.src = 'blob:https://www.tiktok.com/item-1';
  el.currentSrc = el.src;
  await el.play();
  await sleep(80);
  return el;
}

test('a reused feed element that rewinds mints one reset for the new item', async () => {
  const h = loadHook();
  const el = await startedElement(h);
  const afterStart = h.resets.length;
  assert.ok(afterStart >= 1, 'the first item mints a generation');

  el.currentTime = 6;
  el.dispatch('timeupdate');
  await sleep(30);
  assert.equal(h.resets.length, afterStart, 'progress alone is continuity, never a boundary');

  el.currentTime = 0;
  el.dispatch('timeupdate');
  await sleep(30);
  assert.equal(h.resets.length, afterStart + 1, 'the rewind resets the program');

  el.dispatch('timeupdate');
  await sleep(30);
  assert.equal(h.resets.length, afterStart + 1, 'one reset per item, not one per timeupdate');
});

test('an emptied element mints a reset for the next item', async () => {
  const h = loadHook();
  const el = await startedElement(h);
  const before = h.resets.length;
  el.dispatch('emptied');
  await sleep(30);
  assert.equal(h.resets.length, before + 1, 'emptied is a boundary');
});

test('a src attribute change on the media element mints a reset', async () => {
  const h = loadHook();
  const el = await startedElement(h);
  await sleep(30);
  const before = h.resets.length;
  el.src = 'blob:https://www.tiktok.com/item-2';
  el.currentSrc = el.src;
  h.mutations([{ type: 'attributes', attributeName: 'src', target: el, addedNodes: [], removedNodes: [] }]);
  await sleep(220);
  assert.ok(h.resets.length > before, 'the new source is a new program');
});

test('a loadedmetadata event on a new source mints a reset', async () => {
  const h = loadHook();
  const el = await startedElement(h);
  const before = h.resets.length;
  el.dispatch('emptied');
  el.src = 'blob:https://www.tiktok.com/item-3';
  el.currentSrc = el.src;
  el.dispatch('loadedmetadata');
  await sleep(60);
  assert.equal(h.resets.length, before + 2, 'emptied plus the new metadata each mint one');
});
