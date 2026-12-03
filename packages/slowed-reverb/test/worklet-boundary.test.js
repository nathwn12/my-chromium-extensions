'use strict';

/* global require, __dirname, setImmediate */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

function loadWorklet() {
  let Processor = null;
  let clock = 0;
  const messages = [];
  const sandbox = {
    console,
    Math,
    Number,
    Float32Array,
    sampleRate: 48000,
    registerProcessor: (name, impl) => { Processor = impl; },
    AudioWorkletProcessor: class {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (message) => messages.push(message),
        };
      }
    },
  };
  Object.defineProperty(sandbox, 'currentTime', { get: () => clock });
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readSource('dattorro-worklet.js'), sandbox, { filename: 'dattorro-worklet.js' });
  const processor = new Processor();
  const inputs = [[new Float32Array(128)]];
  const outputs = [[new Float32Array(128)]];
  return {
    messages,
    arm(message) { processor.port.onmessage({ data: message }); },
    setTime(value) { clock = value; },
    render() { processor.process(inputs, outputs); },
  };
}

test('worklet: posts exactly one boundary-hit per arming', () => {
  const worklet = loadWorklet();
  const boundary = { type: 'boundary', anchorCtx: 0, anchorMedia: 10, rate: 1.5, start: 5, end: 20 };
  worklet.arm(boundary);

  worklet.setTime(6.5);
  worklet.render();
  assert.equal(worklet.messages.length, 0, 'before the projected end no hit is posted');

  worklet.setTime(7);
  worklet.render();
  assert.equal(JSON.stringify(worklet.messages), JSON.stringify([{ type: 'boundary-hit' }]));

  worklet.render();
  worklet.setTime(30);
  worklet.render();
  assert.equal(worklet.messages.length, 1, 'no repeat until re-armed');

  worklet.arm({ ...boundary, anchorCtx: 7, anchorMedia: 10.5 });
  worklet.render();
  assert.equal(worklet.messages.length, 2, 're-arming allows exactly one more hit');
});

function loadContentScript({ deferSeek = false } = {}) {
  const docListeners = new Map();
  const posted = [];
  const seeks = [];
  const nodes = [];
  const mediaList = [];

  class StubMedia {
    constructor() {
      this.currentSrc = 'https://music.youtube.com/stream/s1';
      this.srcObject = null;
      this.readyState = 4;
      this.paused = false;
      this.ended = false;
      this.isConnected = true;
      this.playbackRate = 1;
      this.preservesPitch = true;
      this.muted = false;
      this.volume = 1;
      this.duration = 180;
      this._time = 0;
      this._pendingSeek = null;
    }
    get currentTime() { return this._time; }
    set currentTime(value) {
      seeks.push(value);
      if (!deferSeek) {
        this._time = value;
        return;
      }
      this._pendingSeek = value;
    }
    commitSeek() {
      if (this._pendingSeek === null) return;
      this._time = this._pendingSeek;
      this._pendingSeek = null;
    }
    captureStream() {
      const track = { kind: 'audio', stop() {} };
      return { getAudioTracks: () => [track], getTracks: () => [track], addEventListener() {} };
    }
    addEventListener() {}
    removeEventListener() {}
  }
  StubMedia.HAVE_CURRENT_DATA = 2;

  const context = {
    state: 'running',
    currentTime: 12,
    destination: {},
    onstatechange: null,
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createGain: () => {
      const gain = {
        value: 0,
        cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; },
        setTargetAtTime(value) { this.value = value; },
      };
      return { gain, connect() {}, disconnect() {} };
    },
    async resume() {},
    async suspend() {},
    async close() {},
  };

  class StubWorkletNode {
    constructor() {
      this.port = { onmessage: null, postMessage: (message) => posted.push(message) };
      nodes.push(this);
    }
    connect() {}
    disconnect() {}
  }

  const document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    querySelectorAll: () => mediaList.slice(),
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener() {},
  };
  const window = { addEventListener() {}, removeEventListener() {} };
  const section = { start: 30, end: 60, threshold: 59.95 };
  const actions = {
    createPlayerActions: () => ({
      start() {}, stop() {}, sync() {},
      setSongId() {}, invalidateSongIdentity() {}, suspendSongIdentity() {},
      setPlayerVolume() {}, restoreVolume() {},
      getArmedBoundary: () => section,
    }),
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    queueMicrotask,
    location: { origin: 'https://music.youtube.com', href: 'https://music.youtube.com/watch?v=s1' },
    HTMLMediaElement: StubMedia,
    AudioContext: class { constructor() { return context; } },
    AudioWorkletNode: StubWorkletNode,
    MutationObserver: class { observe() {} disconnect() {} },
    SlowedReverbPlayerActions: actions,
    chrome: {
      runtime: {
        id: 'test-extension',
        onMessage: { addListener() {} },
        sendMessage: async (message) => (message && message.type === 'GET_TAB_RUNTIME_STATE'
          ? { eligible: true, bypass: false, settings: { slow: 1, reverbIntensity: 0.5, lockPitch: false } }
          : { ok: true }),
        getURL: (name) => String(name),
      },
      storage: { onChanged: { addListener() {} } },
    },
    document,
    window,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readSource('shared.js'), sandbox, { filename: 'shared.js' });
  vm.runInContext(readSource('content-script.js'), sandbox, { filename: 'content-script.js' });

  return {
    addMedia() {
      const media = new StubMedia();
      mediaList.push(media);
      return media;
    },
    fire(type, target) {
      if (type === 'seeked' && target && typeof target.commitSeek === 'function') target.commitSeek();
      for (const fn of docListeners.get(type) || []) fn({ target });
    },
    posted,
    seeks,
    nodes,
  };
}

const settle = async (rounds = 8) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('content script: a boundary hit after the main thread corrected does not double-seek', async () => {
  const env = loadContentScript();
  const media = env.addMedia();
  env.fire('play', media);
  await settle();
  assert.equal(env.nodes.length, 1, 'the worklet node attached');

  env.fire('seeking', media);
  const armed = env.posted.filter((message) => message.type === 'boundary');
  assert.ok(armed.length >= 1, 'the anchor was posted on seeking');
  assert.deepEqual(
    [armed[0].anchorCtx, armed[0].anchorMedia, armed[0].rate, armed[0].start, armed[0].end],
    [12, 0, 1, 30, 60],
  );

  const port = env.nodes[0].port;
  media._time = 30;
  env.seeks.length = 0;
  port.onmessage({ data: { type: 'boundary-hit' } });
  assert.deepEqual(env.seeks, [], 'no seek when the main thread already corrected');

  media._time = 60;
  env.seeks.length = 0;
  port.onmessage({ data: { type: 'boundary-hit' } });
  assert.deepEqual(env.seeks, [30], 'one seek to start when still past end - guard');
});

test('content script: a boundary seek that defers observable position does not rearm at the old end', async () => {
  const env = loadContentScript({ deferSeek: true });
  const media = env.addMedia();
  env.fire('play', media);
  await settle();
  assert.equal(env.nodes.length, 1, 'the worklet node attached');
  const port = env.nodes[0].port;
  const posted = () => env.posted.filter((message) => message.type === 'boundary');

  const beforeArm = posted().length;
  env.fire('seeking', media);
  const armed = posted().slice(beforeArm);
  assert.equal(armed.length, 1, 'one arm per seeking event');
  assert.equal(armed[0].anchorMedia, 0, 'a deferred setter does not change the readable position');

  media._time = 60;
  env.seeks.length = 0;
  const beforeHit = posted().length;
  port.onmessage({ data: { type: 'boundary-hit' } });
  assert.deepEqual(env.seeks, [30], 'the hit seeks once toward the loop start');

  for (const message of posted().slice(beforeHit)) {
    const worklet = loadWorklet();
    worklet.arm(message);
    worklet.setTime(message.anchorCtx);
    worklet.render();
    assert.deepEqual(
      worklet.messages,
      [],
      'rearm at anchorMedia ' + message.anchorMedia + ' is at or past end ' + message.end
        + ' and posts a hit at its own anchor',
    );
  }

  env.fire('seeked', media);
  const committed = posted();
  assert.equal(committed[committed.length - 1].anchorMedia, 30, 'the seeked rearm anchors at the new position');

  port.onmessage({ data: { type: 'boundary-hit' } });
  assert.deepEqual(env.seeks, [30], 'no duplicate seek once the playhead is at the loop start');
});
