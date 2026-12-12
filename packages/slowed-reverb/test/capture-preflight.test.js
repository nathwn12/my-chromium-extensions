'use strict';

/* global require, __dirname */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PKG = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(PKG, file), 'utf8');
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function makeEnv() {
  const stats = { captures: 0, contexts: [] };
  const timers = new Map();
  let timerId = 1;
  globalThis.setTimeout = (fn, ms) => {
    const id = timerId++;
    timers.set(id, fn);
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  const intervals = new Map();
  let intervalId = 100000;
  globalThis.setInterval = (fn, ms) => {
    const id = intervalId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => intervals.delete(id);
  globalThis.location = {
    href: 'https://music.youtube.com/watch?v=song-a',
    origin: 'https://music.youtube.com',
  };

  function param(initial) {
    return {
      value: initial,
      cancelAndHoldAtTime() {},
      cancelScheduledValues() {},
      setValueAtTime(v) { this.value = v; },
      setTargetAtTime(v) { this.value = v; },
      linearRampToValueAtTime(v) { this.value = v; },
    };
  }
  function gain(initial) {
    return { gain: param(initial), connect() {}, disconnect() {} };
  }

  class StubMedia extends EventTarget {
    constructor(init) {
      super();
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.preservesPitch = true;
      this.mozPreservesPitch = true;
      this.webkitPreservesPitch = true;
      this._muted = false;
      this.mutedWrites = [];
      this.volume = 1;
      this.paused = false;
      this.ended = false;
      this.readyState = 4;
      this.currentSrc = 'https://music.youtube.com/stream/song-a';
      this.srcObject = null;
      this.isConnected = true;
      this.tracks = [];
      Object.assign(this, init);
    }
    get muted() { return this._muted; }
    set muted(value) {
      const next = Boolean(value);
      if (next === this._muted) return;
      this._muted = next;
      this.mutedWrites.push(next);
    }
    pause() { this.paused = true; }
    captureStream() {
      stats.captures += 1;
      if (this.captureMode === 'throw') throw new Error('capture blocked (stub)');
      const track = {
        kind: 'audio',
        stopped: false,
        muted: this.captureMode === 'muted',
        listeners: {},
        addEventListener(type, fn) {
          (this.listeners[type] = this.listeners[type] || []).push(fn);
        },
        removeEventListener(type, fn) {
          const list = this.listeners[type] || [];
          const i = list.indexOf(fn);
          if (i >= 0) list.splice(i, 1);
        },
        dispatch(type) {
          for (const fn of (this.listeners[type] || []).slice()) fn({ target: this });
        },
        stop() { this.stopped = true; },
      };
      this.tracks.push(track);
      return {
        getAudioTracks: () => [track],
        getTracks: () => [track],
        addEventListener() {},
      };
    }
  }
  StubMedia.HAVE_CURRENT_DATA = 2;

  class StubContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      stats.contexts.push(this);
    }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return gain(0); }
    createDynamicsCompressor() {
      return {
        threshold: param(0), knee: param(0), ratio: param(1),
        attack: param(0), release: param(0), connect() {}, disconnect() {},
      };
    }
    async resume() { this.state = 'running'; }
    async suspend() { this.state = 'suspended'; }
    async close() { this.state = 'closed'; }
  }
  class StubWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    connect() {}
    disconnect() {}
  }

  const runtimeHandlers = [];
  globalThis.chrome = {
    runtime: {
      id: 'test-extension-id',
      onMessage: { addListener(fn) { runtimeHandlers.push(fn); } },
      sendMessage: async (msg) => {
        if (msg && msg.type === 'GET_TAB_RUNTIME_STATE') {
          return { eligible: true, bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } };
        }
        return { ok: true };
      },
      getURL: (p) => String(p),
    },
  };

  const docListeners = {};
  const winListeners = {};
  const mediaElements = [];
  globalThis.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    querySelectorAll: () => mediaElements.filter((m) => m.isConnected),
    querySelector: () => mediaElements.find((m) => m.isConnected) || null,
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type] || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  };
  globalThis.window = {
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener() {},
    postMessage() {},
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.HTMLMediaElement = StubMedia;
  globalThis.AudioContext = StubContext;
  globalThis.AudioWorkletNode = StubWorkletNode;

  for (const file of ['shared.js', 'content-script.js']) {
    vm.runInThisContext(read(file), { filename: file });
  }

  async function settle(rounds = 12) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
      await new Promise((resolve) => realSetTimeout(resolve, 0));
    }
  }
  function fireDoc(type, target) {
    for (const fn of (docListeners[type] || []).slice()) fn({ target });
  }
  function live() {
    let out = null;
    for (const fn of runtimeHandlers) fn({ type: 'GET_LIVE_STATUS' }, {}, (v) => { out = v; });
    return out;
  }
  function fireInterval(delay) {
    for (const entry of intervals.values()) {
      if (entry.ms === delay) entry.fn();
    }
  }
  function add(init) {
    const media = new StubMedia(init);
    mediaElements.push(media);
    return media;
  }
  async function attach(media) {
    fireDoc('play', media);
    for (let i = 0; i < 30; i += 1) {
      await settle(2);
      if (media.muted === true || stats.captures > 0) return;
    }
  }
  function restore() {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    delete globalThis.location;
    delete globalThis.__slowedReverbAudioContent;
    delete globalThis.SlowedReverbShared;
  }
  return { stats, timers, settle, fireDoc, fireInterval, live, add, attach, restore };
}

async function drive(init, mutate) {
  const env = makeEnv();
  try {
    await env.settle(12);
    const media = env.add(init);
    await env.attach(media);
    if (mutate) await mutate(env, media);
    await env.settle(20);
    return {
      captures: env.stats.captures,
      muted: media.muted,
      rate: media.playbackRate,
      tracks: media.tracks.map((track) => track.stopped),
      status: env.live(),
      media,
    };
  } finally {
    env.restore();
  }
}

const LOCAL = 'https://music.youtube.com/stream/song-a';
const REMOTE = 'https://rr9.googlevideo.com/videoplayback?id=song-b';

test('cross-origin media without CORS approval is never captured and stays audible', async () => {
  const out = await drive({ currentSrc: REMOTE });
  assert.strictEqual(out.captures, 0, 'no capture of a cross-origin source');
  assert.strictEqual(out.muted, false, 'the element stays audible');
  assert.strictEqual(out.rate, 0.8, 'speed still applies through the element');
  assert.strictEqual(out.status.fallbackCount, 1, 'the controller is in fallback');
});

test('same-origin media is still captured and muted by the graph', async () => {
  const out = await drive({ currentSrc: LOCAL });
  assert.ok(out.captures >= 1, 'same-origin capture still happens');
  assert.strictEqual(out.muted, true, 'the graph owns the element mute');
  assert.strictEqual(out.rate, 0.8, 'speed still applies');
  assert.strictEqual(out.status.attachedCount, 1, 'the graph is attached');
});

test('CORS-approved cross-origin media is captured', async () => {
  const out = await drive({ currentSrc: REMOTE, crossOrigin: 'anonymous' });
  assert.ok(out.captures >= 1, 'CORS approval permits capture');
  assert.strictEqual(out.muted, true, 'the graph owns the mute');
});

test('credentialed CORS approval is captured like anonymous approval', async () => {
  const out = await drive({ currentSrc: REMOTE, crossOrigin: 'use-credentials' });
  assert.ok(out.captures >= 1, 'credentialed CORS permits capture');
  assert.strictEqual(out.muted, true, 'the graph owns the mute');
});

test('blob and data sources are treated as local and captured', async () => {
  for (const src of ['blob:https://music.youtube.com/9f1c', 'data:audio/mp4;base64,AAAA']) {
    const out = await drive({ currentSrc: src });
    assert.ok(out.captures >= 1, src + ' permits capture');
    assert.strictEqual(out.muted, true, src + ' graph owns the mute');
  }
});

test('a source swap to a cross-origin URL releases the tap and stays audible', async () => {
  const out = await drive({ currentSrc: LOCAL }, async (env, media) => {
    assert.strictEqual(media.muted, true, 'setup: the local source is captured');
    media.currentSrc = REMOTE;
    media.dispatchEvent(new Event('emptied'));
    env.fireDoc('emptied', media);
    media.dispatchEvent(new Event('loadedmetadata'));
    env.fireDoc('loadedmetadata', media);
  });
  assert.strictEqual(out.captures, 1, 'the remote source is never captured');
  assert.strictEqual(out.muted, false, 'the element stays audible');
  assert.strictEqual(out.rate, 0.8, 'speed still applies through the element');
  assert.ok(out.tracks.every((stopped) => stopped), 'the old capture track was released');
});

test('a later same-origin source re-captures after a cross-origin fallback', async () => {
  const out = await drive({ currentSrc: REMOTE }, async (env, media) => {
    assert.strictEqual(media.muted, false, 'setup: remote source blocked');
    media.currentSrc = LOCAL;
    media.dispatchEvent(new Event('emptied'));
    env.fireDoc('emptied', media);
    media.dispatchEvent(new Event('loadedmetadata'));
    env.fireDoc('loadedmetadata', media);
    env.fireDoc('play', media);
  });
  assert.ok(out.captures >= 1, 'a local source is captured after recovery');
  assert.strictEqual(out.muted, true, 'the graph owns the mute again');
});
test('a muted capture track keeps the original audible and builds no silent graph', async () => {
  const env = makeEnv();
  try {
    await env.settle(12);
    const media = env.add({ currentSrc: LOCAL, captureMode: 'muted' });
    await env.attach(media);
    await env.settle(20);
    assert.strictEqual(env.stats.captures, 1, 'one capture probe, no retry storm');
    assert.strictEqual(media.muted, false, 'the original stays audible');
    assert.strictEqual(media.playbackRate, 0.8, 'speed applies through the element');
    assert.strictEqual(env.live().attachedCount, 0, 'no graph feeds the destination');
    assert.ok(env.live().fallbackCount >= 1, 'the controller is in fallback');
    assert.strictEqual(media.tracks[0].listeners.unmute.length, 1, 'an unmute watcher is installed');
  } finally {
    env.restore();
  }
});

test('a track muted after attach falls back safely, then recovers on unmute', async () => {
  const env = makeEnv();
  try {
    await env.settle(12);
    const media = env.add({ currentSrc: LOCAL });
    await env.attach(media);
    await env.settle(20);
    assert.strictEqual(media.muted, true, 'setup: graph owns the element');
    const before = env.stats.captures;
    const track = media.tracks[media.tracks.length - 1];
    track.muted = true;
    track.dispatch('mute');
    await env.settle(20);
    assert.strictEqual(media.muted, false, 'the original becomes audible');
    assert.strictEqual(media.playbackRate, 0.8, 'speed applies through the element');
    assert.strictEqual(env.live().attachedCount, 0, 'the silent graph is detached');
    assert.ok(env.live().fallbackCount >= 1, 'fallback is live');
    assert.strictEqual(track.stopped, false, 'the watched track is kept for unmute');
    assert.strictEqual(env.stats.captures, before, 'no retry while the track is muted');

    track.muted = false;
    track.dispatch('unmute');
    await env.settle(30);
    assert.ok(env.stats.captures > before, 'capture resumes after unmute');
    assert.strictEqual(media.muted, true, 'the graph owns the element again');
    assert.strictEqual(env.live().attachedCount, 1, 'the graph is attached again');
  } finally {
    env.restore();
  }
});

test('a silent source swap recovers terminal fallback at the safety poll', async () => {
  const env = makeEnv();
  try {
    await env.settle(12);
    const media = env.add({ currentSrc: REMOTE });
    await env.attach(media);
    await env.settle(20);
    assert.strictEqual(env.stats.captures, 0, 'setup: remote source blocked');
    assert.strictEqual(media.muted, false, 'setup: audible');

    media.currentSrc = LOCAL;
    env.fireInterval(5000);
    await env.settle(30);
    assert.ok(env.stats.captures >= 1, 'a same-origin source is probed without a play event');
    assert.strictEqual(media.muted, true, 'the graph owns the element again');
    assert.strictEqual(env.live().attachedCount, 1, 'the graph is attached');
    assert.strictEqual(env.live().fallbackCount, 0, 'fallback cleared');
  } finally {
    env.restore();
  }
});

test('throwing captureStream stays bounded across repeated same-source plays', async () => {
  const env = makeEnv();
  try {
    await env.settle(12);
    const media = env.add({ currentSrc: LOCAL, captureMode: 'throw' });
    await env.attach(media);
    await env.settle(20);
    const before = env.stats.captures;
    for (let i = 0; i < 10; i += 1) {
      env.fireDoc('play', media);
      await env.settle(4);
    }
    const delta = env.stats.captures - before;
    console.log('    churn measurement: captures after 10 same-source plays = ' + delta);
    assert.ok(delta <= 2, 'same-source repeated plays must not re-probe capture (' + delta + ')');
    assert.strictEqual(media.muted, false, 'the element stays audible');
    assert.strictEqual(media.playbackRate, 0.8, 'speed still applies');
  } finally {
    env.restore();
  }
});
