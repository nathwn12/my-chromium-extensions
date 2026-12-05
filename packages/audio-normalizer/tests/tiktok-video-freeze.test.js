'use strict';
// Silent, deterministic regression for the TikTok "video frozen, audio continues" report.
// No browser, no audio device, no playback: the graph is a fake and frame presentation is
// a counter. The two browser facts encoded here are cited in the test body.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const WORKLET_URL = 'chrome-extension://test-id/audio/normalizer-worklet.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + label);
    await sleep(10);
  }
}

function loadHook() {
  const edges = new Set();
  const contexts = [];
  const docListeners = {};
  let eid = 1;
  const edgeKey = (a, b) => a._eid + '->' + b._eid;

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
    connect(dest) { if (dest) edges.add(edgeKey(this, dest)); return dest; }
    disconnect(dest) {
      if (!dest) {
        for (const k of [...edges]) if (k.startsWith(this._eid + '->')) edges.delete(k);
      } else edges.delete(edgeKey(this, dest));
    }
  }

  class FakeMediaElement extends FakeElement {
    constructor() {
      super();
      this.tagName = 'VIDEO';
      this.src = '';
      this.paused = false;
      this._muted = false;
      this.mutedWrites = [];
      this.videoFrames = 0;
      // Spy on the assign the hook makes in armHookGuard/restoreHookGuard.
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
    // W3C Media Capture from DOM Elements: a muted media element's VideoTrack
    // "ceases to capture new frames", so the last frame is what stays visible.
    // https://w3c.github.io/mediacapture-fromelement/#html-media-element-media-capture-extensions
    presentFrame() { if (!this._muted) this.videoFrames += 1; return this.videoFrames; }
  }

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new FakeAudioNode(this);
      this.destination._eid = 900000 + contexts.length;
      this.audioWorklet = { addModule: async () => {} };
      this._listeners = {};
      contexts.push(this);
    }
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
    removeEventListener() {}
    async resume() { if (this.state !== 'closed') this.state = 'running'; }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createGain() { return new FakeAudioNode(this); }
    createMediaElementSource(el) {
      if (el.__tnSource) throw new DOMException('already captured', 'InvalidStateError');
      const node = new FakeAudioNode(this);
      node.mediaElement = el;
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
  const documentStub = {
    documentElement: docEl,
    visibilityState: 'visible',
    querySelectorAll() { return []; },
    addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
    removeEventListener() {},
  };
  const windowStub = {
    addEventListener() {}, removeEventListener() {}, postMessage() {},
    AudioContext: FakeAudioContext, OfflineAudioContext: FakeAudioContext,
    webkitAudioContext: undefined,
  };
  const sandbox = {
    window: windowStub, document: documentStub,
    location: { href: 'https://www.tiktok.com/' },
    Element: FakeElement, HTMLMediaElement: FakeMediaElement,
    AudioNode: FakeAudioNode, AudioContext: FakeAudioContext,
    OfflineAudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} },
    DOMException, URL: globalThis.URL, console, setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox, { filename: 'page-hook.js' });
  const control = (action, payload) => sandbox.__tnHookV6(action, payload || {});
  control('start', { gainDb: 0, workletUrl: WORKLET_URL });

  // Audio reaches the destination when the source has a path there; per W3C the
  // WebAudio feed is independent of the element's muted flag.
  // https://w3c.github.io/mediacapture-fromelement/ and WebAudio/web-audio-api#1202
  const audioFlows = (el) => {
    const src = el.__tnSource;
    if (!src || src.context.state !== 'running') return false;
    const seen = new Set([src._eid]);
    const queue = [src._eid];
    while (queue.length) {
      const current = queue.shift();
      if (current === src.context.destination._eid) return true;
      for (const k of edges) {
        const [a, b] = k.split('->').map(Number);
        if (a === current && !seen.has(b)) { seen.add(b); queue.push(b); }
      }
    }
    return false;
  };

  return { control, contexts, FakeMediaElement, audioFlows };
}

test('feed re-attach of an already-captured video must not mute it: frames keep advancing while audio flows', async () => {
  const h = loadHook();
  await waitFor(() => h.contexts.length > 0, 'the media session context');
  const video = new h.FakeMediaElement();

  await video.play();
  await waitFor(() => video.__tnAttached === true && h.audioFlows(video), 'the first attach');
  assert.equal(video.muted, false, 'the first attach restores the pre-guard mute value');
  const source = video.__tnSource;
  assert.ok(source, 'the element owns its one source node');

  // TikTok feed churn: an ended/emptied video is detached from the session but
  // keeps the same source node, then the same element is replayed.
  video.dispatchEvent({ type: 'ended' });
  await waitFor(() => video.__tnAttached !== true, 'the feed detach');
  assert.equal(video.__tnSource, source, 'detach never drops the captured source');
  assert.equal(h.audioFlows(video), true, 'audio keeps flowing across the detach');

  const writesBefore = video.mutedWrites.length;
  const framesBefore = video.videoFrames;
  await video.play();

  // The freeze window is synchronous: armHookGuard assigns muted = true before
  // the first await in the cached-source attach path.
  video.presentFrame();
  assert.equal(video.videoFrames, framesBefore + 1,
    'the captured video presents a frame during re-attach, not a held last frame');
  assert.deepEqual(video.mutedWrites.slice(writesBefore), [],
    'the hook never mutes an element that is already captured into WebAudio');

  await waitFor(() => video.__tnAttached === true, 'the re-attach');
  assert.equal(video.muted, false, 'the element is left unmuted');
  assert.equal(h.audioFlows(video), true, 'audio still reaches the destination');
  assert.equal(video.__tnSource, source, 'the cached source is reused, never re-captured');
  assert.equal(h.contexts.length, 1, 're-attach creates no second context');
});
