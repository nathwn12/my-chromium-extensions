'use strict';

/* global require, __dirname, globalThis */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function createEnv() {
  const order = [];
  let sourceConnected = false;
  let masterValue = 0;

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let timerId = 1;
  let virtualNow = 0;
  const timers = new Map();
  globalThis.setTimeout = (cb, ms = 0) => {
    const id = timerId++;
    timers.set(id, { cb, ms, due: virtualNow + ms });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  globalThis.setInterval = () => timerId++;
  globalThis.clearInterval = () => {};

  async function settle(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
      await new Promise((resolve) => realSetTimeout(resolve, 0));
      runTimers();
    }
  }
  function fireTimer(id) {
    const entry = timers.get(id);
    if (!entry) return false;
    timers.delete(id);
    virtualNow = Math.max(virtualNow, entry.due);
    entry.cb();
    return true;
  }
  function runTimers(max = 1000) {
    let n = 0;
    while (timers.size > 0 && n < max) {
      const [id] = timers.entries().next().value;
      fireTimer(id);
      n++;
    }
    return n;
  }
  function timerDelays() {
    return [...timers.values()].map((e) => e.ms);
  }
  function restore() {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    globalThis.__slowedReverbAudioContent = undefined;
  }

  const runtimeHandlers = [];
  globalThis.chrome = {
    runtime: {
      onMessage: {
        addListener(fn) {
          runtimeHandlers.push(fn);
        },
      },
      sendMessage: async (msg) => {
        if (msg && msg.type === 'GET_TAB_RUNTIME_STATE') {
          return { eligible: true, bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } };
        }
        return { ok: true };
      },
      getURL: (p) => String(p),
    },
  };

  const mediaElements = [];
  class StubMedia extends EventTarget {
    constructor() {
      super();
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.preservesPitch = true;
      this.mozPreservesPitch = true;
      this.webkitPreservesPitch = true;
      this._muted = false;
      this.volume = 1;
      this.paused = false;
      this.ended = false;
      this.readyState = 4;
      this.currentSrc = 'https://music.youtube.com/watch?v=stub';
      this.srcObject = null;
      this.isConnected = true;
      this.pauseCalled = false;
    }
    get muted() {
      return this._muted;
    }
    set muted(next) {
      const value = Boolean(next);
      if (value === this._muted) return;
      this._muted = value;
      order.push({ op: 'muted', value, gain: masterValue, connected: sourceConnected, at: virtualNow });
    }
    pause() {
      this.paused = true;
      this.pauseCalled = true;
    }
    captureStream() {
      const track = { kind: 'audio', stop() {} };
      return {
        getAudioTracks: () => [track],
        getTracks: () => [track],
        addEventListener() {},
        removeEventListener() {},
      };
    }
  }
  StubMedia.HAVE_NOTHING = 0;
  StubMedia.HAVE_METADATA = 1;
  StubMedia.HAVE_CURRENT_DATA = 2;
  StubMedia.HAVE_FUTURE_DATA = 3;
  StubMedia.HAVE_ENOUGH_DATA = 4;

  class StubAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    makeParam(owner) {
      return {
        value: 0,
        cancelAndHoldAtTime() {
          order.push({ op: 'cancel', owner, at: virtualNow });
        },
        cancelScheduledValues() {
          order.push({ op: 'cancel', owner, at: virtualNow });
        },
        setValueAtTime(value) {
          this.value = value;
          if (owner === 'master') masterValue = value;
        },
        linearRampToValueAtTime(value) {
          this.value = value;
          if (owner === 'master') {
            masterValue = value;
            order.push({ op: 'ramp-zero', value, gain: masterValue, connected: sourceConnected, at: virtualNow });
          }
        },
        setTargetAtTime(value) {
          this.value = value;
          if (owner === 'master') masterValue = value;
        },
      };
    }
    createMediaStreamSource() {
      return {
        connect() {
          sourceConnected = true;
          order.push({ op: 'source-connect', at: virtualNow });
        },
        disconnect() {
          sourceConnected = false;
          order.push({ op: 'source-disconnect', at: virtualNow });
        },
      };
    }
    createGain() {
      const index = this.gainCount || 0;
      this.gainCount = index + 1;
      const owner = index === 2 ? 'master' : 'other';
      const gain = this.makeParam(owner);
      return {
        gain,
        connect() {},
        disconnect() {},
      };
    }
    async resume() {
      this.state = 'running';
    }
    async suspend() {
      this.state = 'suspended';
    }
    async close() {
      this.state = 'closed';
    }
  }

  class StubWorkletNode {
    constructor() {
      this.port = { postMessage() {} };
    }
    connect() {}
    disconnect() {}
  }

  const docListeners = {};
  const winListeners = {};
  globalThis.location = { origin: 'https://music.youtube.com', href: 'https://music.youtube.com/' };
  globalThis.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    querySelector: () => null,
    querySelectorAll: () => mediaElements.filter((m) => m.isConnected),
    addEventListener(type, fn) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
  };
  globalThis.window = {
    addEventListener(type, fn) {
      (winListeners[type] = winListeners[type] || []).push(fn);
    },
    postMessage() {},
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.HTMLMediaElement = StubMedia;
  globalThis.AudioContext = StubAudioContext;
  globalThis.AudioWorkletNode = StubWorkletNode;
  globalThis.__slowedReverbAudioContent = undefined;

  for (const file of ['shared.js', 'content-script.js']) {
    const full = path.join(ROOT, file);
    vm.runInThisContext(fs.readFileSync(full, 'utf8'), { filename: full });
  }

  function sendRuntime(msg) {
    for (const fn of runtimeHandlers) fn(msg, {}, () => {});
  }
  function fireDoc(type, target) {
    for (const fn of docListeners[type] || []) fn({ target });
  }
  function fireWin(type, data) {
    for (const fn of winListeners[type] || []) {
      fn({ source: globalThis.window, origin: globalThis.location.origin, data });
    }
  }
  function addMedia() {
    const m = new StubMedia();
    mediaElements.push(m);
    return m;
  }
  async function attach() {
    const m = addMedia();
    fireDoc('play', m);
    for (let i = 0; i < 40 && !(m.muted === true && m.playbackRate === 0.8); i++) {
      await settle(2);
      runTimers(40);
    }
    assert.equal(m.muted, true, 'precondition: the effect attached and muted the element');
    return m;
  }

  return {
    order,
    timers,
    timerDelays,
    fireTimer,
    runTimers,
    now: () => virtualNow,
    restore,
    settle,
    sendRuntime,
    fireDoc,
    fireWin,
    addMedia,
    attach,
    token: () => globalThis.__slowedReverbAudioContent.__testGetHookToken(),
  };
}

function firstIndex(order, predicate) {
  return order.findIndex(predicate);
}

test('teardown waits for the gain ramp before disconnect and unmute', async (t) => {
  const env = createEnv();
  t.after(env.restore);
  await env.attach();

  env.order.length = 0;
  env.sendRuntime({
    type: 'APPLY_TAB_STATE',
    eligible: true,
    bypass: true,
    settings: { slow: 0.8, reverbIntensity: 0.5 },
  });

  const immediate = env.order.slice();
  assert.ok(
    immediate.some((e) => e.op === 'ramp-zero'),
    'bypass must schedule the master-gain ramp to zero before any teardown work; order=' + JSON.stringify(immediate)
  );
  assert.equal(
    immediate.some((e) => e.op === 'source-disconnect'),
    false,
    'disconnect must wait for the ramp; order=' + JSON.stringify(immediate)
  );
  assert.equal(
    immediate.some((e) => e.op === 'muted' && e.value === false),
    false,
    'unmute must wait for disconnect; order=' + JSON.stringify(immediate)
  );

  const rampAt = env.order.find((e) => e.op === 'ramp-zero').at;
  let teardownDelay = null;
  for (const [id, entry] of [...env.timers.entries()]) {
    env.fireTimer(id);
    if (firstIndex(env.order, (e) => e.op === 'source-disconnect') !== -1) {
      teardownDelay = entry.ms;
      break;
    }
  }
  assert.ok(
    teardownDelay !== null,
    'teardown must be gated behind a real timer, not a zero-delay microtask; delays=' + JSON.stringify(env.timerDelays())
  );
  assert.ok(teardownDelay >= 8, 'teardown wait must cover the 8 ms gain ramp; delay=' + teardownDelay);

  const disconnect = env.order.find((e) => e.op === 'source-disconnect');
  const unmute = env.order.find((e) => e.op === 'muted' && e.value === false);
  assert.ok(disconnect, 'missing disconnect after the wait; order=' + JSON.stringify(env.order));
  assert.ok(unmute, 'missing unmute after the wait; order=' + JSON.stringify(env.order));
  assert.ok(
    disconnect.at - rampAt >= 8,
    'disconnect ran ' + (disconnect.at - rampAt) + ' ms after the ramp; order=' + JSON.stringify(env.order)
  );
  assert.ok(
    unmute.at - rampAt >= 8,
    'unmute ran ' + (unmute.at - rampAt) + ' ms after the ramp; order=' + JSON.stringify(env.order)
  );
  assert.ok(unmute.at >= disconnect.at, 'unmute ran before disconnect; order=' + JSON.stringify(env.order));
});

test('bypass does not write muted on a connected route', async (t) => {
  const env = createEnv();
  t.after(env.restore);
  const media = await env.attach();

  env.order.length = 0;
  env.sendRuntime({
    type: 'APPLY_TAB_STATE',
    eligible: true,
    bypass: true,
    settings: { slow: 0.8, reverbIntensity: 0.5 },
  });
  media.dispatchEvent(new Event('volumechange'));
  env.fireWin('message', {
    __slra: true,
    type: 'SLRA_VOLUME_STATE',
    id: 700,
    token: env.token(),
    volume: 20,
    applied: true,
    source: 'player',
  });
  await env.settle(3);

  const mutedWrites = env.order.filter((e) => e.op === 'muted');
  assert.equal(
    mutedWrites.some((e) => e.value === true),
    false,
    'bypass must not re-mute a disconnected route; order=' + JSON.stringify(env.order)
  );
  assert.equal(mutedWrites.length, 1, 'expected one hand-back unmute; order=' + JSON.stringify(env.order));
  assert.equal(mutedWrites[0].gain, 0, 'unmute ran while the graph was still audible; order=' + JSON.stringify(env.order));
  assert.equal(mutedWrites[0].connected, false, 'unmute ran while the graph was connected; order=' + JSON.stringify(env.order));
});
