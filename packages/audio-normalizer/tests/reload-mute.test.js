'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';

function loadedReloadDocument() {
  class FakeMediaElement {
    constructor() {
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
    addEventListener() {}
    removeEventListener() {}
    querySelectorAll() { return []; }
    play() { return Promise.resolve(); }
  }
  class FakeNode { connect() {} disconnect() {} }
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new FakeNode();
      this.audioWorklet = { addModule: async () => {} };
    }
    addEventListener() {}
    removeEventListener() {}
    async resume() {}
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { return new FakeNode(); }
    createMediaElementSource() { return new FakeNode(); }
  }
  class FakeWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    connect() {} disconnect() {}
    set onprocessorerror(v) {} get onprocessorerror() { return null; }
  }

  const media = new FakeMediaElement();
  const sandbox = {
    window: {
      addEventListener() {}, removeEventListener() {}, postMessage() {},
      AudioContext: FakeContext, OfflineAudioContext: FakeContext,
    },
    document: {
      documentElement: { getAttribute: () => WORKLET_URL, setAttribute() {}, removeAttribute() {} },
      querySelectorAll: () => [media],
      addEventListener() {}, removeEventListener() {},
    },
    location: { href: 'https://example.com/watch' },
    Element: FakeMediaElement,
    HTMLMediaElement: FakeMediaElement,
    AudioNode: FakeNode,
    AudioContext: FakeContext,
    OfflineAudioContext: FakeContext,
    AudioWorkletNode: FakeWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} },
    DOMException, URL, console,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox, { filename: 'page-hook.js' });
  return { sandbox, media };
}

test('reload with pending transient state leaves media unmuted', () => {
  const doc = loadedReloadDocument();
  const control = (action, payload) => doc.sandbox.__tnHookV6(action, payload || {});

  control('start', { reason: 'document-state', gainDb: 0, workletUrl: WORKLET_URL });

  const detail = ' muted=' + doc.media.muted
    + ' mutedWrites=' + JSON.stringify(doc.media.mutedWrites)
    + ' prevMuted=' + doc.media.__tnGuardPrevMuted
    + ' guarding=' + doc.media.__tnGuarding;
  assert.equal(doc.media.muted, false, 'START auto-attach must not mute site media:' + detail);
  assert.deepEqual(
    doc.media.mutedWrites,
    [],
    'the extension writes no mute on reload auto-attach:' + detail,
  );
});
