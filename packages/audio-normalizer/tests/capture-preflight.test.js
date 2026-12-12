'use strict';
// Capture preflight: a cross-origin element without CORS approval must NOT be
// captured. createMediaElementSource on such an element outputs silence by
// platform design and is irreversible (Web Audio 1.22.4 Security), so capturing
// it is worse than leaving it native. Same-origin, blob:/MSE, MediaStream and
// CORS-approved sources stay eligible. DRM/EME media is never captured.
// Silent: page-hook.js runs in a VM, no browser, no audio device.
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
  const captureCalls = [];
  const contexts = [];
  class FakeElement {
    constructor() {
      this._listeners = Object.create(null);
      this.tagName = 'VIDEO';
      this.muted = false;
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
  class FakeNode { connect() { return undefined; } disconnect() {} }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new FakeNode();
      this.audioWorklet = { addModule: async () => {} };
      contexts.push(this);
    }
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { const node = new FakeNode(); node.context = this; return node; }
    createMediaElementSource(el) {
      captureCalls.push(el);
      const node = new FakeNode();
      node.context = this;
      return node;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  class FakeWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    connect() {}
    disconnect() {}
    set onprocessorerror(v) {}
    get onprocessorerror() { return null; }
  }
  const docEl = {
    getAttribute: () => WORKLET_URL,
    setAttribute() {},
    removeAttribute() {},
  };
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
    location: { href: 'https://www.tiktok.com/foryou', origin: 'https://www.tiktok.com', hostname: 'www.tiktok.com' },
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
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });
  return { control, captureCalls, contexts, FakeElement };
}

const status = (h) => h.control('status', {});

test('cross-origin media without CORS approval is never captured and stays audible', async () => {
  const h = loadHook();
  await sleep(60);
  const el = new h.FakeElement();
  el.src = 'https://cdn.example.net/clip.mp4';
  await el.play();
  await sleep(120);
  assert.equal(h.captureCalls.length, 0, 'no createMediaElementSource for a CORS-less cross-origin source');
  assert.equal(el.muted, false, 'the element is never muted');
  assert.equal(el.__tnAttached, undefined, 'it is not marked attached');
  const s = status(h);
  assert.equal(s.reasons.corsPreflight, 1, 'the reason code reaches the status surface');
  assert.equal(s.unprocessed, 1, 'and it counts as unprocessed (popup Limited)');
});

test('same-origin media is captured', async () => {
  const h = loadHook();
  await sleep(60);
  const el = new h.FakeElement();
  el.src = 'https://www.tiktok.com/media/clip.mp4';
  await el.play();
  await sleep(120);
  assert.equal(h.captureCalls.length, 1, 'same-origin capture is safe and happens');
});

test('blob: (MSE-inherited) media is captured', async () => {
  const h = loadHook();
  await sleep(60);
  const el = new h.FakeElement();
  el.src = 'blob:https://www.tiktok.com/9b2f-4c11';
  await el.play();
  await sleep(120);
  assert.equal(h.captureCalls.length, 1, 'a MediaSource blob URL inherits the page origin');
});

test('cross-origin media WITH crossOrigin approval is captured', async () => {
  const h = loadHook();
  await sleep(60);
  const el = new h.FakeElement();
  el.src = 'https://cdn.example.net/clip.mp4';
  el.crossOrigin = 'anonymous';
  await el.play();
  await sleep(120);
  assert.equal(h.captureCalls.length, 1, 'a CORS-mode element can be captured without silence');
});

test('DRM/EME media is left untouched and reported, never captured', async () => {
  const h = loadHook();
  await sleep(60);
  const el = new h.FakeElement();
  el.src = 'https://www.tiktok.com/media/clip.mp4';
  el.mediaKeys = {};
  await el.play();
  await sleep(120);
  assert.equal(h.captureCalls.length, 0, 'EME media is not capturable');
  assert.equal(el.muted, false, 'and it is never muted');
  assert.equal(status(h).reasons.drm, 1, 'the status names the DRM reason');
});
