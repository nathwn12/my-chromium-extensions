'use strict';

/* global require, __dirname */


const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PKG = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(PKG, f), 'utf8');

function loadPageHook(opts) {
  opts = opts || {};
  const posted = [];
  const listeners = [];
  const timers = [];
  let timerId = 1;
  const sandbox = {
    console,
    Uint8Array,
    Date,
    Math,
    JSON,
    String,
    setTimeout(fn, ms) {
      const id = timerId++;
      timers.push({ id, fn, ms, repeat: false });
      return id;
    },
    clearTimeout(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    setInterval(fn, ms) {
      const id = timerId++;
      timers.push({ id, fn, ms, repeat: true });
      return id;
    },
    clearInterval(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  };
  sandbox.window = {
    postMessage(msg) {
      posted.push(msg);
    },
    addEventListener(type, fn, opts) {
      listeners.push({ type, fn, opts });
    },
  };
  sandbox.document = {
    documentElement: { dataset: { slraToken: 'token-minted-by-content-script' } },
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => opts.player || null,
    querySelectorAll: () => (opts.players ? opts.players : opts.player ? [opts.player] : []),
  };
  sandbox.location = { href: 'https://music.youtube.com/watch?v=x', origin: 'https://music.youtube.com' };
  vm.createContext(sandbox);
  vm.runInContext(read('page-hook.js'), sandbox, { filename: 'page-hook.js' });
  const fireWindow = (type, event) => {
    for (const entry of listeners) if (entry.type === type) entry.fn(event);
  };
  return { posted, listeners, sandbox, fireWindow };
}

test('A3: a song query replies with the id the player reports now', () => {
  const player = {
    getVideoData: () => ({ video_id: 'song-read-now', title: 'Read now' }),
  };
  const { posted, sandbox, fireWindow } = loadPageHook({ player });
  fireWindow('message', {
    source: sandbox.window,
    data: { __slra: true, type: 'SLRA_QUERY_SONG', id: 7, token: 'token-minted-by-content-script' },
  });
  const reply = posted.find((m) => m && m.type === 'SLRA_SONG_STATE');
  assert.ok(reply, 'the hook must answer a query');
  assert.equal(reply.id, 7, 'the reply carries the correlation id');
  assert.equal(reply.videoId, 'song-read-now', 'and the id the player reports');
});

test('A4: a song query with a wrong token, or an unreadable player, replies null', () => {
  const player = { getVideoData: () => ({ video_id: 'song-read-now' }) };
  const wrong = loadPageHook({ player });
  wrong.fireWindow('message', {
    source: wrong.sandbox.window,
    data: { __slra: true, type: 'SLRA_QUERY_SONG', id: 8, token: 'not-the-token' },
  });
  assert.equal(wrong.posted.filter((m) => m && m.type === 'SLRA_SONG_STATE').length, 0, 'a wrong token is ignored');

  const empty = loadPageHook();
  empty.fireWindow('message', {
    source: empty.sandbox.window,
    data: { __slra: true, type: 'SLRA_QUERY_SONG', id: 9, token: 'token-minted-by-content-script' },
  });
  const reply = empty.posted.find((m) => m && m.type === 'SLRA_SONG_STATE');
  assert.ok(reply, 'an unreadable player still answers');
  assert.equal(reply.videoId, null, 'with no id, never with a guess');
});

test('A: page-hook READY carries the token the content script demands', () => {
  const { posted } = loadPageHook();
  const ready = posted.find((m) => m && m.type === 'SLRA_PAGE_HOOK_READY');
  assert.ok(ready, 'hook must post SLRA_PAGE_HOOK_READY on install');
  assert.strictEqual(typeof ready.token, 'string', 'READY must carry a token');
  assert.ok(ready.token.length > 0, 'READY token must be non-empty');
  assert.strictEqual(ready.token, 'token-minted-by-content-script', 'READY token must match data-slra-token');
});

test('A2: re-injecting page-hook.js does not duplicate listeners', () => {
  const env = loadPageHook();
  const before = env.listeners.length;
  vm.runInContext(read('page-hook.js'), env.sandbox, { filename: 'page-hook.js' });
  assert.strictEqual(env.listeners.length, before, 'sentinel guard must prevent a second listener set');
  const reinjects = env.posted.filter((m) => m && m.reason === 'reinject');
  assert.ok(reinjects.length >= 1, 'second run must emit SLRA_PAGE_REVIVE(reinject)');
});

test('B: background re-injects content-script.js when the tab is unreachable', () => {
  const src = read('background.js');
  assert.ok(
    /files:\s*\[[^\]]*'content-script\.js'/.test(src),
    'pushTabState catch must re-install the ISOLATED content script'
  );
  assert.ok(
    /files:\s*\[[^\]]*'player-actions\.js'[^\]]*'content-script\.js'/.test(src),
    'the fallback must install player-actions.js before content-script.js'
  );
});

test('B2 (vm-stub): a visible media element wins when several elements are tracked', async () => {
  let mediaProvider = null;
  const playerActions = {
    createPlayerActions(settings) {
      mediaProvider = settings.mediaProvider;
      return {
        start() {},
        sync() {},
        stop() {},
        setSongId() {},
        suspendSongIdentity() {},
        invalidateSongIdentity() {},
        setPlayerVolume() {},
        restoreVolume() {},
      };
    },
  };
  const env = createContentEnv({ playerActions });
  const hidden = env.addMedia(false);
  const visible = env.addMedia(false);
  visible.getClientRects = () => [{}];
  env.fireDoc('play', hidden);
  env.fireDoc('play', visible);
  await env.settle(8);

  assert.strictEqual(typeof mediaProvider, 'function', 'precondition: the content script wired the provider');
  assert.strictEqual(mediaProvider(), visible, 'the visible tracked element outranks the first tracked element');

  visible.isConnected = false;
  assert.strictEqual(mediaProvider(), hidden, 'the remaining connected element stays available');
});

test('B3 (vm-stub): a known connected media element costs no DOM query and no layout read', async () => {
  let mediaProvider = null;
  const playerActions = {
    createPlayerActions(settings) {
      mediaProvider = settings.mediaProvider;
      return {
        start() {},
        sync() {},
        stop() {},
        setSongId() {},
        suspendSongIdentity() {},
        invalidateSongIdentity() {},
        setPlayerVolume() {},
        restoreVolume() {},
      };
    },
  };
  const env = createContentEnv({ playerActions });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(8);
  assert.strictEqual(mediaProvider(), media, 'precondition: the tracked element resolves');

  let queries = 0;
  let layouts = 0;
  const querySelectorAll = env.sandbox.document.querySelectorAll;
  env.sandbox.document.querySelectorAll = (...args) => {
    queries += 1;
    return querySelectorAll(...args);
  };
  media.getClientRects = () => {
    layouts += 1;
    return [{}];
  };
  media.getBoundingClientRect = () => {
    layouts += 1;
    return { width: 1 };
  };

  assert.strictEqual(mediaProvider(), media, 'the known element is returned');
  assert.strictEqual(queries, 0, 'the hot path must not query the DOM');
  assert.strictEqual(layouts, 0, 'the hot path must not force layout');
});

test('B4 (vm-stub): the fallback lookup runs at most once per 500 ms', async () => {
  let mediaProvider = null;
  const playerActions = {
    createPlayerActions(settings) {
      mediaProvider = settings.mediaProvider;
      return {
        start() {},
        sync() {},
        stop() {},
        setSongId() {},
        suspendSongIdentity() {},
        invalidateSongIdentity() {},
        setPlayerVolume() {},
        restoreVolume() {},
      };
    },
  };
  const env = createContentEnv({ playerActions });
  await env.settle(8);
  assert.strictEqual(typeof mediaProvider, 'function', 'precondition: the content script wired the provider');

  let queries = 0;
  const querySelectorAll = env.sandbox.document.querySelectorAll;
  env.sandbox.document.querySelectorAll = (...args) => {
    queries += 1;
    return querySelectorAll(...args);
  };

  assert.strictEqual(mediaProvider(), null, 'no media element exists');
  assert.strictEqual(mediaProvider(), null, 'the second immediate call is throttled');
  assert.strictEqual(queries, 1, 'two immediate calls with no known element run one query');

  env.advance(500);
  mediaProvider();
  assert.strictEqual(queries, 2, 'the next window allows one more query');
});

test('F1 (vm-stub): a navigation revive restores visibility ranking inside the lookup throttle window', async () => {
  let mediaProvider = null;
  const playerActions = {
    createPlayerActions(settings) {
      mediaProvider = settings.mediaProvider;
      return {
        start() {},
        sync() {},
        stop() {},
        setSongId() {},
        suspendSongIdentity() {},
        invalidateSongIdentity() {},
        setPlayerVolume() {},
        restoreVolume() {},
      };
    },
  };
  const env = createContentEnv({ playerActions });
  const hidden = env.addMedia(false);
  const visible = env.addMedia(false);
  visible.getClientRects = () => [{}];
  env.fireDoc('play', hidden);
  env.fireDoc('play', visible);
  await env.settle(8);
  assert.strictEqual(mediaProvider(), visible, 'precondition: the visible element is cached before navigation');

  visible.isConnected = false;
  const nextVisible = env.addMedia(false);
  nextVisible.getClientRects = () => [{}];
  env.fireWin('pageshow', {});
  env.fireDoc('play', nextVisible);
  await env.settle(8);

  assert.strictEqual(mediaProvider(), nextVisible,
    'a navigation revive must discard the throttle so the visible element wins');
});

async function waitForLive(env, predicate, timeoutMs = 1000) {
  let value = null;
  for (let elapsed = 0; elapsed <= timeoutMs; elapsed += 10) {
    value = await predicate();
    if (value) return { ok: true, ms: elapsed, value };
    await env.settle(2);
  }
  return { ok: false, ms: timeoutMs, value };
}

function liveStatus(env) {
  let status = null;
  env.sendRuntime({ type: 'GET_LIVE_STATUS' }, (reply) => { status = reply; });
  return status;
}

test('F3 (vm-stub): a navigation retargets the controller to the new visible element within 1s', async () => {
  let mediaProvider = null;
  const playerActions = {
    createPlayerActions(settings) {
      mediaProvider = settings.mediaProvider;
      return {
        start() {},
        sync() {},
        stop() {},
        setSongId() {},
        suspendSongIdentity() {},
        invalidateSongIdentity() {},
        setPlayerVolume() {},
        restoreVolume() {},
      };
    },
  };
  const env = createContentEnv({ playerActions, runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const oldMedia = env.addMedia(false);
  oldMedia.getClientRects = () => [{}];
  let oldCaptures = 0;
  const captureOld = oldMedia.captureStream.bind(oldMedia);
  oldMedia.captureStream = () => { oldCaptures += 1; return captureOld(); };
  env.fireDoc('play', oldMedia);
  const before = await waitForLive(env, () => {
    const status = liveStatus(env);
    return status && status.contextState === 'running' && status.attachedCount >= 1 ? status : null;
  });
  assert.strictEqual(before.ok, true,
    'precondition: the first element attaches and the context runs; got ' + JSON.stringify(before));
  assert.strictEqual(oldCaptures, 1, 'precondition: the first element owns the only capture');

  oldMedia.getClientRects = () => [];
  const nextVisible = env.addMedia(false);
  nextVisible.getClientRects = () => [{}];
  let nextCaptures = 0;
  const captureNext = nextVisible.captureStream.bind(nextVisible);
  nextVisible.captureStream = () => { nextCaptures += 1; return captureNext(); };
  env.fireWin('yt-navigate-start', {});
  env.fireWin('yt-navigate-finish', {});
  env.fireDoc('playing', nextVisible);

  const after = await waitForLive(env, () => {
    const status = liveStatus(env);
    return status && nextCaptures >= 1 && status.attachedCount >= 1 && status.contextState === 'running'
      ? { ...status, nextCaptures } : null;
  });
  assert.strictEqual(after.ok, true,
    'within 1s the new visible element must own a capture with an active context; got '
      + JSON.stringify({ ...after, oldCaptures, nextCaptures, provider: mediaProvider() === nextVisible }));
  assert.strictEqual(mediaProvider(), nextVisible, 'the visible element is the player-actions target');
  assert.strictEqual(after.value.attachedCount, 1, 'only one controller stays attached');
  assert.strictEqual(oldCaptures, 1, 'the hidden stale element is not captured again');
  assert.strictEqual(env.stats.tracks[0].stopped, true, 'the stale capture is released');
  assert.strictEqual(oldMedia.muted, false, 'the hidden stale element stays unmuted');
});

test('B5 (vm-stub): neutral settings never capture or mute the element', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 1, reverbIntensity: 0 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 20; i++) await env.settle(2);

  assert.strictEqual(env.stats.tracks.length, 0, 'a neutral element must not be captured');
  assert.strictEqual(media.muted, false, 'a neutral element must keep the page mute state');
  assert.strictEqual(media.playbackRate, 1, 'a neutral element must keep the native rate');
});

test('B6 (vm-stub): the graph holds the element volume as its total gain', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  media.volume = 0.15;
  env.fireDoc('play', media);
  for (let i = 0; i < 20; i++) await env.settle(2);

  assert.strictEqual(env.stats.tracks.length, 1, 'precondition: a non-neutral element is captured');
  const [dry, comp, master] = env.stats.gains;
  const params = env.stats.workletParams.at(-1);
  assert.ok(dry && comp && master && params, 'precondition: the graph has dry, wet and master stages');
  const total = master.value * (dry.value + comp.value * params.wetGain);
  assert.ok(Math.abs(total - 0.15) < 1e-9,
    '0.15 at the element must be 0.15 at the output, got ' + total.toFixed(6));
});

test('B7 (vm-stub): a volume change at the neutral boundary leaves native audio audible', async () => {
  const env = createContentEnv();
  const media = env.addMedia(false);
  let muted = false;
  Object.defineProperty(media, 'muted', {
    configurable: true,
    get() { return muted; },
    set(value) {
      muted = Boolean(value);
      media.dispatchEvent(new Event('volumechange'));
    },
  });

  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: the active graph holds the mute');
  assert.strictEqual(env.stats.tracks.length, 1, 'precondition: one capture is held');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 1, reverbIntensity: 0, volume: 20 } });
  media.volume = 0.4;
  media.dispatchEvent(new Event('volumechange'));
  await env.settle(8);

  assert.strictEqual(media.muted, false, 'neutral must hand the element back unmuted');
  assert.strictEqual(media.volume, 0.4, 'neutral must leave the element volume alone');
  assert.strictEqual(env.stats.tracks.at(-1).stopped, true, 'neutral must stop the capture');
});

test('B8 (vm-stub): a volume change with reverb keeps the output at the element volume', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  media.volume = 0.15;
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: the graph holds the mute');

  media.volume = 0.6;
  media.dispatchEvent(new Event('volumechange'));
  await env.settle(4);

  const [dry, comp, master] = env.stats.gains;
  const params = env.stats.workletParams.at(-1);
  const total = master.value * (dry.value + comp.value * params.wetGain);
  assert.ok(Math.abs(total - 0.6) < 1e-9,
    '0.6 at the element must be 0.6 at the output, got ' + total.toFixed(6));
  assert.strictEqual(media.muted, true, 'the active graph keeps the element muted');
});

function wheelVolumeEnv(runtimeSettings) {
  let pageHookApi = null;
  const playerActions = {
    createPlayerActions(settings) {
      pageHookApi = settings.pageHook;
      return {
        start() {},
        sync() {},
        stop() {},
        setSongId() {},
        suspendSongIdentity() {},
        invalidateSongIdentity() {},
        setPlayerVolume() {},
        restoreVolume() {},
      };
    },
  };
  const env = createContentEnv({ playerActions, runtimeSettings });
  return { env, request: (percent) => {
    void pageHookApi.setVolume(percent);
    return env.posted.find((m) => m && m.type === 'SLRA_SET_VOLUME');
  } };
}

function applyAtPageHook(request, video) {
  const hook = loadPageHook({ player: video });
  hook.sandbox.document.documentElement.dataset.slraToken = request.token;
  hook.fireWindow('message', { source: hook.sandbox.window, data: request });
  assert.equal(video.setCalls, 1, 'precondition: the page hook applied the wheel volume');
  return video;
}

function testVideo() {
  return { muted: false, setCalls: 0, setVolume() { this.setCalls += 1; }, getVolume() { return 60; } };
}

test('B9 (vm-stub): a wheel at neutral 1x leaves the element unmuted; reverb keeps the mute', async () => {
  const neutral = wheelVolumeEnv({ slow: 1, reverbIntensity: 0 });
  const neutralMedia = neutral.env.addMedia(false);
  neutral.env.fireDoc('play', neutralMedia);
  await neutral.env.settle(20);
  assert.strictEqual(liveStatus(neutral.env).attachedCount, 0, 'precondition: neutral never attaches');

  const neutralRequest = neutral.request(60);
  assert.ok(neutralRequest, 'precondition: wheel volume follows the page-hook path');
  const neutralVideo = applyAtPageHook(neutralRequest, testVideo());
  assert.strictEqual(neutralVideo.muted, false, 'a neutral 1x wheel must leave the element unmuted');

  const active = wheelVolumeEnv({ slow: 0.8, reverbIntensity: 0.5 });
  const activeMedia = active.env.addMedia(false);
  active.env.fireDoc('play', activeMedia);
  for (let i = 0; i < 40 && liveStatus(active.env).attachedCount === 0; i++) await active.env.settle(2);
  assert.strictEqual(liveStatus(active.env).attachedCount, 1, 'precondition: reverb-active attaches');

  const activeRequest = active.request(60);
  assert.ok(activeRequest, 'precondition: wheel volume follows the page-hook path');
  assert.strictEqual(activeRequest.keepMuted, true, 'reverb-active volume keeps the element muted');
  const activeVideo = applyAtPageHook(activeRequest, testVideo());
  assert.strictEqual(activeVideo.muted, true, 'the reverb mute guard still holds');
});

function createContentEnv(opts = {}) {
  const stats = { ensureHooksCalls: 0, addModuleCalls: 0, contexts: 0, disconnects: 0, tracks: [], gains: [], workletParams: [], workletNodes: [] };

  const realSetTimeout = globalThis.setTimeout;
  const intervals = new Map();
  let intervalId = 100000;

  let clock = Date.now();
  function FakeDate(...args) {
    return args.length ? new Date(...args) : new Date(clock);
  }
  FakeDate.now = () => clock;

  const sandbox = {
    console,
    Date: FakeDate,
    Math,
    JSON,
    Object,
    Promise,
    Array,
    Uint8Array,
    Number,
    Error,
    String,
    Boolean,
    URL,
    queueMicrotask,
  };

  const heldTimeouts = [];
  sandbox.setTimeout = (cb) => {
    if (env.holdTimeouts) {
      heldTimeouts.push(cb);
      return -heldTimeouts.length;
    }
    queueMicrotask(cb);
    return 1;
  };
  sandbox.clearTimeout = () => {};
  sandbox.setInterval = (cb, ms) => {
    const id = intervalId++;
    intervals.set(id, { cb, ms });
    return id;
  };
  sandbox.clearInterval = (id) => intervals.delete(id);

  sandbox.location = { origin: 'https://music.youtube.com', href: 'https://music.youtube.com/' };
  sandbox.crypto = globalThis.crypto;

  class StubMedia extends EventTarget {
    constructor(muted) {
      super();
      this._listenerCounts = new Map();
      this.playbackRate = 1;
      this.preservesPitch = true;
      this.mozPreservesPitch = true;
      this.webkitPreservesPitch = true;
      this.muted = Boolean(muted);
      this.volume = 1;
      this.paused = false;
      this.ended = false;
      this.readyState = 4;
      this.currentSrc = 'https://music.youtube.com/stream';
      this.srcObject = null;
      this.isConnected = true;
    }
    addEventListener(type, fn, opts) {
      this._listenerCounts.set(type, (this._listenerCounts.get(type) || 0) + 1);
      return super.addEventListener(type, fn, opts);
    }
    removeEventListener(type, fn, opts) {
      this._listenerCounts.set(type, Math.max(0, (this._listenerCounts.get(type) || 0) - 1));
      return super.removeEventListener(type, fn, opts);
    }
    listenerCountFor(type) {
      return this._listenerCounts.get(type) || 0;
    }
    pause() {
      this.paused = true;
    }
    captureStream() {
      const track = {
        kind: 'audio',
        stopped: false,
        stop() {
          this.stopped = true;
        },
      };
      stats.tracks.push(track);
      return { getAudioTracks: () => [track], getTracks: () => [track], addEventListener() {} };
    }
  }
  StubMedia.HAVE_CURRENT_DATA = 2;

  class StubAudioContext {
    constructor() {
      stats.contexts += 1;
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
      this.onstatechange = null;
      this.audioWorklet = {
        addModule: async () => {
          stats.addModuleCalls += 1;
          if (env.workletFails) throw new Error('blocked by CSP');
        },
      };
    }
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {
          stats.disconnects += 1;
        },
      };
    }
    createGain() {
      const gain = {
        value: 0,
        cancelScheduledValues() {
          stats.dipCancels = (stats.dipCancels || 0) + 1;
        },
        setValueAtTime(v) {
          gain.value = v;
        },
        setTargetAtTime(v) {
          gain.value = v;
        },
      };
      stats.gains.push(gain);
      return { gain, connect() {}, disconnect() {} };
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
      stats.workletNodes.push(this);
      this.port = {
        postMessage(msg) {
          if (msg && msg.type === 'setParams') stats.workletParams.push(msg.params);
        },
      };
    }
    connect() {}
    disconnect() {}
  }

  const runtimeHandlers = [];
  sandbox.chrome = {
    runtime: {
      id: 'test-extension-id',
      onMessage: {
        addListener(fn) {
          runtimeHandlers.push(fn);
        },
        removeListener(fn) {
          const index = runtimeHandlers.indexOf(fn);
          if (index >= 0) runtimeHandlers.splice(index, 1);
        },
      },
      sendMessage: async (msg) => {
        if (env.invalidated) throw new Error('Extension context invalidated.');
        if (msg && msg.type === 'ENSURE_TAB_HOOKS') {
          stats.ensureHooksCalls += 1;
          return { ok: true };
        }
        if (msg && msg.type === 'GET_TAB_RUNTIME_STATE') {
          if (env.runtimeFails) throw new Error('Could not establish connection. Receiving end does not exist.');
          if (env.runtimeResponses && env.runtimeResponses.length) return env.runtimeResponses.shift();
          return {
            eligible: true,
            bypass: false,
            settings: env.runtimeSettings || { slow: 0.8, reverbIntensity: 0.5 },
          };
        }
        return { ok: true };
      },
      getURL: (p) => {
        stats.getURLCalls = (stats.getURLCalls || 0) + 1;
        if (env.getUrlInvalidated) throw new Error('Extension context invalidated.');
        return p;
      },
    },
  };

  const docListeners = {};
  const winListeners = {};
  const mediaElements = [];
  sandbox.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    querySelectorAll: () => mediaElements.filter((m) => m.isConnected),
    addEventListener: (type, fn) => {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
  };
  const posted = [];
  sandbox.window = {
    addEventListener: (type, fn) => {
      (winListeners[type] = winListeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    postMessage: (msg) => {
      posted.push(msg);
    },
  };
  sandbox.MutationObserver = class {
    constructor() {
      stats.observers = (stats.observers || 0) + 1;
    }
    observe() {}
    disconnect() {}
  };
  sandbox.HTMLMediaElement = StubMedia;
  sandbox.AudioContext = StubAudioContext;
  sandbox.AudioWorkletNode = StubWorkletNode;

  const env = {
    sandbox,
    stats,
    posted,
    heldTimeouts,
    holdTimeouts: false,
    flushHeldTimeouts() {
      const list = heldTimeouts.splice(0);
      for (const cb of list) cb();
    },
    invalidated: false,
    workletFails: false,
    runtimeFails: false,
    docListeners,
    winListeners,
    addMedia(muted) {
      const media = new StubMedia(muted);
      mediaElements.push(media);
      return media;
    },
    fireDoc(type, target, props) {
      for (const fn of docListeners[type] || []) fn({ target, ...props });
    },
    fireWin(type, event) {
      for (const fn of winListeners[type] || []) fn(event);
    },
    sendRuntime(msg, respond) {
      for (const fn of runtimeHandlers) fn(msg, {}, respond || (() => {}));
    },
    counts: () => ({
      runtimeHandlers: runtimeHandlers.length,
      docListeners: Object.values(docListeners).reduce((n, a) => n + a.length, 0),
      winListeners: Object.values(winListeners).reduce((n, a) => n + a.length, 0),
      observers: stats.observers || 0,
    }),
    async settle(rounds = 8) {
      for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((r) => realSetTimeout(r, 0));
      }
    },
    advance(ms) {
      clock += ms;
    },
    intervalDelays: () => [...intervals.values()].map((t) => t.ms),
    runIntervalByDelay(ms) {
      const entry = [...intervals.values()].find((t) => t.ms === ms);
      if (!entry) throw new Error('no interval with delay ' + ms + '; have ' + JSON.stringify([...intervals.values()].map((t) => t.ms)));
      return { entry };
    },
  };

  Object.assign(env, opts);

  if (env.playerActions) sandbox.SlowedReverbPlayerActions = env.playerActions;

  vm.createContext(sandbox);
  for (const file of ['shared.js', 'content-script.js']) {
    vm.runInContext(read(file), sandbox, { filename: file });
  }
  return env;
}

test('C (contract): bypass overrides the page mute and hands audio back', async () => {
  const env = createContentEnv();
  const media = env.addMedia(true);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: effect attached and slowed');
  assert.strictEqual(media.muted, true, 'precondition: attached element is muted');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(4);

  assert.strictEqual(media.playbackRate, 1, 'bypass restores the original rate');
  assert.strictEqual(media.muted, false, 'bypass unmutes, even if the page had muted itself');
});

test('D: the 2 s watchdog survives an invalidated extension context', async () => {
  const env = createContentEnv();
  env.getUrlInvalidated = true;
  env.workletFails = true;

  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(10);
  env.advance(6000);
  const before = env.stats.getURLCalls || 0;

  const entry = env.runIntervalByDelay(2000).entry;
  assert.doesNotThrow(() => entry.cb(), 'watchdog tick must not throw when chrome.runtime.getURL throws');
  assert.ok((env.stats.getURLCalls || 0) > before, 'watchdog tick must actually reach chrome.runtime.getURL');
});

test('R2 (vm-stub): a burst of external rate writes is coalesced', async () => {
  const env = createContentEnv();
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(8);
  env.holdTimeouts = true;
  const before = env.stats.dipCancels || 0;
  for (let i = 0; i < 5; i++) {
    media.playbackRate = 1;
    media.dispatchEvent(new Event('ratechange'));
  }
  const immediate = (env.stats.dipCancels || 0) - before;
  env.advance(60);
  env.flushHeldTimeouts();
  const total = (env.stats.dipCancels || 0) - before;
  console.log('     ratechange burst: ' + immediate + ' immediate dips, ' + total + ' total for 5 events');
  assert.ok(total <= 2, 'five ratechange events must collapse to at most one correction plus one trailing');
});

test('M2 (vm-stub): protected media is never captured or muted', async () => {
  for (const protect of [(media) => { media.mediaKeys = {}; }, (media) => { media.encrypted = () => true; }]) {
    const env = createContentEnv();
    const media = env.addMedia(false);
    protect(media);
    env.fireDoc('play', media);
    for (let i = 0; i < 20 && env.stats.tracks.length === 0; i++) await env.settle(2);
    assert.strictEqual(env.stats.tracks.length, 0, 'a protected element must not be tapped');
    assert.strictEqual(media.muted, false, 'a protected element must keep the page mute');
  }
});

test('M3 (vm-stub): protected media falls back to element playbackRate, unmuted', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  media.mediaKeys = {};
  env.fireDoc('play', media);
  for (let i = 0; i < 20; i++) await env.settle(2);
  assert.strictEqual(env.stats.tracks.length, 0, 'a protected element must not be tapped');
  assert.strictEqual(media.playbackRate, 0.8, 'fallback applies speed on the element');
  assert.strictEqual(media.defaultPlaybackRate, 0.8, 'fallback sets the default rate too');
  assert.strictEqual(media.preservesPitch, false, 'pitch follows speed by default');
  assert.strictEqual(media.muted, false, 'fallback never mutes the element');
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.7, reverbIntensity: 0.5, lockPitch: true } });
  await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.7, 'speed changes follow in fallback');
  assert.strictEqual(media.preservesPitch, true, 'lock pitch preserves pitch in fallback');
  assert.strictEqual(media.muted, false);
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 1, reverbIntensity: 0 } });
  await env.settle(2);
  assert.strictEqual(media.playbackRate, 1, 'neutral restores rate 1 in fallback');
  assert.strictEqual(media.muted, false);
});

test('M4 (vm-stub): a throwing captureStream falls back to element rate, unmuted and Active', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.85, reverbIntensity: 0.4 } });
  const media = env.addMedia(false);
  media.captureStream = () => { throw new Error('capture blocked'); };
  env.fireDoc('play', media);
  for (let i = 0; i < 20; i++) await env.settle(2);
  assert.strictEqual(env.stats.tracks.length, 0);
  assert.strictEqual(media.playbackRate, 0.85, 'attach failure applies speed on the element');
  assert.strictEqual(media.muted, false, 'attach failure never leaves the element muted');
  let status = null;
  env.sendRuntime({ type: 'GET_LIVE_STATUS' }, (reply) => { status = reply; });
  assert.ok(status && status.fallbackCount >= 1, 'live status counts the fallback controller');
  assert.strictEqual(status.text, 'Active.');
});

test('M5 (vm-stub): media becoming protected after attach tears down the graph before fallback unmute', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached element is muted');
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: attached rate applied');
  const disconnectsBefore = env.stats.disconnects;
  let statusBefore = null;
  env.sendRuntime({ type: 'GET_LIVE_STATUS' }, (reply) => { statusBefore = reply; });
  assert.strictEqual(statusBefore.attachedCount, 1, 'precondition: one attached controller');

  media.mediaKeys = {};
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  for (let i = 0; i < 20; i++) await env.settle(2);

  assert.ok(env.stats.disconnects > disconnectsBefore, 'protected flip disconnects the live graph source');
  assert.strictEqual(media.muted, false, 'fallback unmutes after graph teardown');
  assert.strictEqual(media.playbackRate, 0.8, 'fallback applies the element rate');
  let status = null;
  env.sendRuntime({ type: 'GET_LIVE_STATUS' }, (reply) => { status = reply; });
  assert.strictEqual(status.attachedCount, 0, 'no controller stays attached to the graph');
  assert.ok(status.fallbackCount >= 1, 'live status counts the fallback controller');
  assert.strictEqual(status.failedCount, 0, 'fallback is not reported as failed');
});

test('M6 (vm-stub): a second processor failure enters fallback instead of reporting failed', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached and muted');
  const firstNode = env.stats.workletNodes.at(-1);
  assert.ok(firstNode && typeof firstNode.onprocessorerror === 'function', 'precondition: processor error hook wired');
  firstNode.onprocessorerror();
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'the one allowed reattach restores the graph');
  const secondNode = env.stats.workletNodes.at(-1);
  assert.ok(secondNode && secondNode !== firstNode, 'precondition: reattach built a new processor node');
  secondNode.onprocessorerror();
  for (let i = 0; i < 20; i++) await env.settle(2);

  assert.strictEqual(media.muted, false, 'exhausted reattach leaves the element unmuted');
  assert.strictEqual(media.playbackRate, 0.8, 'exhausted reattach applies the element rate');
  let status = null;
  env.sendRuntime({ type: 'GET_LIVE_STATUS' }, (reply) => { status = reply; });
  assert.ok(status.fallbackCount >= 1, 'live status counts the fallback controller');
  assert.strictEqual(status.failedCount, 0, 'fallback is not reported as failed');
});

test('M7 (vm-stub): a zero-audio-track rebuild enters fallback unmuted at the element rate', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached and muted');
  const disconnectsBefore = env.stats.disconnects;
  media.captureStream = () => {
    const track = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
    return { getAudioTracks: () => [], getTracks: () => [track], addEventListener() {} };
  };
  media.dispatchEvent(new Event('emptied'));
  for (let i = 0; i < 40; i++) await env.settle(2);

  assert.strictEqual(media.muted, false, 'zero-track rebuild unmutes the element');
  assert.strictEqual(media.playbackRate, 0.8, 'zero-track rebuild applies the element rate');
  assert.ok(env.stats.disconnects > disconnectsBefore, 'zero-track rebuild tears down the stale graph source');
  let status = null;
  env.sendRuntime({ type: 'GET_LIVE_STATUS' }, (reply) => { status = reply; });
  assert.strictEqual(status.attachedCount, 0, 'no controller stays attached to the torn-down graph');
  assert.ok(status.fallbackCount >= 1, 'live status counts the fallback controller');
  assert.strictEqual(status.failedCount, 0, 'fallback is not reported as failed');
});

test('F2 (vm-stub): a service-worker restart mid-playback keeps the pushed song', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(8);
  const href = 'https://music.youtube.com/watch?v=restart-song';
  env.sandbox.location.href = href;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'restart-song', href });
  await env.settle(2);
  assert.deepEqual(recorder.instances[0].songIds.at(-1), { id: 'restart-song', href: href },
    'precondition: the pushed song is adopted');

  env.runtimeFails = true;
  env.fireWin('focus', {});
  await env.settle(2);

  env.runtimeFails = false;
  env.fireWin('focus', {});
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'the recovered controller resumes the same song');
  assert.deepEqual(recorder.instances.at(-1).songIds.at(-1), { id: 'restart-song', href: href },
    'the section identity survives the worker restart');
});

test('E: re-injecting the ISOLATED content script adds no listeners or observers', async () => {
  const env = createContentEnv();
  await env.settle(4);
  const before = env.counts();
  assert.ok(before.runtimeHandlers >= 1, 'precondition: one runtime.onMessage listener');
  assert.ok(before.docListeners >= 3, 'precondition: document listeners registered');

  vm.runInContext(read('shared.js'), env.sandbox, { filename: 'shared.js' });
  vm.runInContext(read('content-script.js'), env.sandbox, { filename: 'content-script.js' });
  await env.settle(4);

  const after = env.counts();
  assert.deepStrictEqual(after, before, 'guard + refresh() must not double-register (was ' + JSON.stringify(before) + ')');
});

test('F: a dead service worker leaves the page inert but self-heals on the next lifecycle event', async () => {
  const env = createContentEnv({ runtimeFails: true });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(10);
  assert.strictEqual(media.playbackRate, 1, 'no runtime state => eligible stays false => nothing attaches');

  env.runtimeFails = false;
  env.fireWin('focus', {});
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'a later focus must retry and attach once the SW answers');
  assert.strictEqual(media.muted, true, 'recovered attach keeps the mute contract');
});

test('G: after a reload the re-injected script retires the orphan instead of adopting it', async () => {
  const env = createContentEnv();
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: old instance attached');
  assert.strictEqual(media.muted, true, 'precondition: old instance holds the mute');

  const oldApi = env.sandbox.__slowedReverbAudioContent;
  env.sandbox.chrome.runtime.id = undefined;
  env.invalidated = true;
  env.getUrlInvalidated = true;

  vm.runInContext(read('shared.js'), env.sandbox, { filename: 'shared.js' });
  vm.runInContext(read('content-script.js'), env.sandbox, { filename: 'content-script.js' });
  await env.settle(4);

  const newApi = env.sandbox.__slowedReverbAudioContent;
  assert.notStrictEqual(newApi, oldApi, 'a dead instance must not be adopted via refresh()');
  assert.strictEqual(typeof oldApi.__testIsRetired, 'function', 'instance API must expose retire()');
  assert.strictEqual(oldApi.__testIsRetired(), true, 'the orphan must be retired');
  assert.strictEqual(media.muted, false, 'retire must hand the element back unmuted (no dead-graph silence)');
  assert.strictEqual(media.playbackRate, 1, 'retire must restore the original rate');

  const delays = env.intervalDelays();
  assert.ok(delays.filter((d) => d === 2000).length <= 1, 'at most one 2 s watchdog: ' + JSON.stringify(delays));
  assert.ok(delays.filter((d) => d === 5000).length <= 1, 'at most one 5 s safety poll: ' + JSON.stringify(delays));
});

function createPlayerActionsRecorder() {
  const instances = [];
  const api = {
    createPlayerActions() {
      const instance = {
        restoreCalls: [],
        playerVolumeCalls: [],
        songIds: [],
        pending: false,
        invalidations: 0,
        suspends: 0,
        started: 0,
        stopped: 0,
        syncs: 0,
        restoreVolume(percent) {
          instance.restoreCalls.push(percent);
        },
        setPlayerVolume(percent, options) {
          instance.playerVolumeCalls.push({ percent: percent, user: Boolean(options && options.user) });
        },
        setSongId(id, href) {
          instance.songIds.push({ id: id, href: href });
          instance.pending = false;
        },
        invalidateSongIdentity() {
          instance.invalidations += 1;
        },
        suspendSongIdentity() {
          instance.suspends += 1;
          instance.pending = true;
        },
        start() {
          instance.started += 1;
        },
        stop() {
          instance.stopped += 1;
        },
        sync() {
          instance.syncs += 1;
        },
      };
      instances.push(instance);
      return instance;
    },
  };
  return { api, instances };
}

function pushPageVolume(env, payload) {
  env.fireWin('message', {
    source: env.sandbox.window,
    origin: 'https://music.youtube.com',
    data: {
      __slra: true,
      type: 'SLRA_VOLUME_STATE',
      token: env.sandbox.__slowedReverbAudioContent.__testGetHookToken(),
      applied: false,
      source: 'player',
      ...payload,
    },
  });
}

test('A5: an ambiguous player DOM answers a readable player, never a guess', () => {
  const first = { getVideoData: () => ({ video_id: 'song-a' }) };
  const second = { getVideoData: () => ({ video_id: 'song-b' }) };
  const { posted, sandbox, fireWindow } = loadPageHook({ players: [first, second] });
  fireWindow('message', {
    source: sandbox.window,
    data: { __slra: true, type: 'SLRA_QUERY_SONG', id: 11, token: 'token-minted-by-content-script' },
  });
  const reply = posted.find((m) => m && m.type === 'SLRA_SONG_STATE');
  assert.ok(reply, 'an ambiguous DOM still answers');
  assert.equal(reply.videoId, 'song-a', 'any readable player is an identity; count is not a veto');
});

function pushHookReady(env) {
  env.fireWin('message', {
    source: env.sandbox.window,
    origin: 'https://music.youtube.com',
    data: { __slra: true, type: 'SLRA_PAGE_HOOK_READY', token: env.sandbox.__slowedReverbAudioContent.__testGetHookToken() },
  });
}

function replyPageSongState(env, payload) {
  env.fireWin('message', {
    source: env.sandbox.window,
    origin: 'https://music.youtube.com',
    data: {
      __slra: true,
      type: 'SLRA_SONG_STATE',
      token: env.sandbox.__slowedReverbAudioContent.__testGetHookToken(),
      ...payload,
    },
  });
}

function songQueries(env) {
  return env.posted.filter((message) => message && message.type === 'SLRA_QUERY_SONG');
}

test('M: a source change asks the player for its id instead of guessing', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);
  assert.equal(songQueries(env).length, 0, 'no read before the source changes');

  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  const query = songQueries(env)[0];
  assert.ok(query, 'a source change must ask the player what it holds');
  assert.equal(query.token, env.sandbox.__slowedReverbAudioContent.__testGetHookToken());

  replyPageSongState(env, { id: query.id, videoId: 'song-b', href: 'https://music.youtube.com/' });
  await env.settle(2);
  assert.deepEqual(
    recorder.instances[0].songIds.at(-1),
    { id: 'song-b', href: 'https://music.youtube.com/' },
    'the id the player reported is adopted'
  );
  assert.equal(recorder.instances[0].invalidations, 0, 'a readable id is not an invalidation');
});

test('P: a read that never answers invalidates, never keeps the old id', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);

  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  assert.equal(songQueries(env).length, 1, 'the read was asked for');
  env.flushHeldTimeouts();
  await env.settle(2);
  assert.equal(recorder.instances[0].invalidations, 1, 'no answer is no identity');
});

test('S: a source change after playback voids a same-id push', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  const href = 'https://music.youtube.com/';
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  env.fireDoc('loadedmetadata', media);
  await env.settle(2);

  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].invalidations, 1, 'a same-id read after a source change invalidates');
  assert.equal(recorder.instances[0].songIds.length, 1, 'and is not delivered as a confirmation');
});

test('T: a source change after playback voids a same-id pull too', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  const href = 'https://music.youtube.com/';
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  env.fireDoc('emptied', media);
  await env.settle(2);
  replyPageSongState(env, { id: songQueries(env)[0].id, videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].invalidations, 1, 'the same id is not a confirmation');
});

test('S2: a same-id query after a source change confirms the visit when URL, href and element agree', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const href = 'https://music.youtube.com/watch?v=song-a';
  env.sandbox.location.href = href;
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  assert.ok(recorder.instances[0].suspends >= 1, 'the source change suspends the section while the read is in flight');
  replyPageSongState(env, { id: songQueries(env)[0].id, videoId: 'song-a', href });
  await env.settle(2);

  assert.equal(recorder.instances[0].invalidations, 0, 'the armed section is not dropped');
  assert.deepEqual(
    recorder.instances[0].songIds.at(-1),
    { id: 'song-a', href },
    'the id is re-confirmed with the navigation it was read in'
  );
});

test('S3: a same-id push after a source change confirms the visit under the same provenance', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const href = 'https://music.youtube.com/watch?v=song-a';
  env.sandbox.location.href = href;
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  env.fireDoc('emptied', media);
  await env.settle(2);
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  assert.equal(recorder.instances[0].invalidations, 0, 'the push is a confirmation, not a stale id');
  assert.deepEqual(
    recorder.instances[0].songIds.at(-1),
    { id: 'song-a', href },
    'the same song is re-adopted with its own provenance'
  );
});

test('S4: a same-id answer still invalidates when the reloaded element is not the tracked one', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const href = 'https://music.youtube.com/watch?v=song-a';
  env.sandbox.location.href = href;
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  const other = env.addMedia(false);
  env.fireDoc('loadedmetadata', other);
  await env.settle(2);
  replyPageSongState(env, { id: songQueries(env)[0].id, videoId: 'song-a', href });
  await env.settle(2);

  assert.equal(recorder.instances[0].invalidations, 1, 'an element other than the tracked one is not a confirmation');
});

test('F1: a provenance-complete same-id push after a timeout re-adopts, but replay still refuses the invalidated id', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const watch = 'https://music.youtube.com/watch?v=song-a';
  env.sandbox.location.href = watch;
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: watch });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.length, 1, 'precondition: A pushed once');

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  assert.equal(songQueries(env).length, 1, 'the read was asked for');
  env.flushHeldTimeouts();
  await env.settle(2);
  assert.equal(recorder.instances[0].invalidations, 1, 'the timeout invalidates (pinned P)');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(2);
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(6);
  const recreated = recorder.instances.at(-1);
  assert.equal(recreated.songIds.length, 0, 'ensurePlayerActions does not replay an invalidated id');

  pushPageSong(env, { videoId: 'song-a', href: watch });
  await env.settle(2);
  const current = recorder.instances.at(-1);
  assert.equal(current.invalidations, 0, 'the recreated controller does not re-invalidate on the later push');
  assert.deepEqual(
    current.songIds.at(-1),
    { id: 'song-a', href: watch },
    'the later push re-adopts with its own provenance',
  );
});

test('U: a different id after a source change is adopted, and recovery works', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  const href = 'https://music.youtube.com/';
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  media.currentTime = 45;
  env.fireDoc('timeupdate', media);
  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  pushPageSong(env, { videoId: 'song-b', href });
  await env.settle(2);
  assert.deepEqual(recorder.instances[0].songIds.at(-1), { id: 'song-b', href }, 'the new song is adopted');
  assert.equal(recorder.instances[0].invalidations, 0, 'a differing id is evidence');
});

test('V: a first load is not a change of song', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  const href = 'https://music.youtube.com/';
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);

  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].invalidations, 0, 'a fresh load must not void the section');
  assert.equal(recorder.instances[0].songIds.length, 1, 'a repeated id is delivered once per navigation');
});

test('Q: a stale read cannot move the cached provenance of an unchanged id', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);

  const hrefA = 'https://music.youtube.com/watch?v=song-a';
  pushPageSong(env, { videoId: 'song-a', href: hrefA });
  await env.settle(2);

  env.sandbox.location.href = 'https://music.youtube.com/watch?v=song-b';
  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  replyPageSongState(env, {
    id: songQueries(env)[0].id,
    videoId: 'song-a',
    href: 'https://music.youtube.com/watch?v=song-b',
  });
  await env.settle(2);

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(2);
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(6);

  assert.deepEqual(
    recorder.instances[1].songIds.at(-1),
    { id: 'song-a', href: hrefA },
    'an unchanged id keeps the navigation it was read in'
  );
});

test('R: a read in flight suspends the armed section', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);

  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  assert.equal(songQueries(env).length, 1, 'the read was asked for');
  assert.equal(recorder.instances[0].suspends, 1, 'nothing may seek while the id is being re-read');
});

test('M2: a player/navigation signal asks the player too', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);

  env.fireWin('yt-player-updated', {});
  await env.settle(2);
  assert.equal(songQueries(env).length, 1, 'a player update asks for the id');
  replyPageSongState(env, { id: songQueries(env)[0].id, videoId: 'song-b', href: 'https://music.youtube.com/' });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.at(-1).id, 'song-b', 'and adopts what it reads');
});

test('M3: a same-song identity query re-confirms a suspended identity', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  const href = 'https://music.youtube.com/watch?v=song-a';
  env.sandbox.location.href = href;
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.length, 1, 'precondition: the song was pushed once');

  env.fireWin('yt-player-updated', {});
  await env.settle(2);
  assert.ok(recorder.instances[0].suspends >= 1, 'the identity query suspends the section');
  const query = songQueries(env).at(-1);
  assert.ok(query, 'the query was posted');

  replyPageSongState(env, { id: query.id, videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.length, 2, 'an unchanged id still re-confirms a suspended identity');
  assert.equal(recorder.instances[0].pending, false, 'the reply clears the suspension');
});

test('M4: a duplicate push keeps dedupe while a superseded reply still confirms', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  const href = 'https://music.youtube.com/watch?v=song-a';
  env.sandbox.location.href = href;
  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.length, 1, 'precondition: the song was pushed once');

  env.fireWin('yt-player-updated', {});
  await env.settle(2);
  const query = songQueries(env).at(-1);
  assert.ok(query, 'the query was posted');

  pushPageSong(env, { videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.length, 1, 'the duplicate push is still deduped');
  assert.equal(recorder.instances[0].pending, true, 'the identity is still suspended');

  replyPageSongState(env, { id: query.id, videoId: 'song-a', href });
  await env.settle(2);
  assert.equal(recorder.instances[0].songIds.length, 2, 'the superseded reply re-confirms the suspended identity');
  assert.equal(recorder.instances[0].pending, false, 'the reply clears the suspension');
});

test('N: an unreadable player invalidates instead of keeping the old id', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);

  env.fireDoc('loadedmetadata', media);
  await env.settle(2);
  replyPageSongState(env, { id: songQueries(env)[0].id, videoId: null });
  await env.settle(2);
  assert.equal(recorder.instances[0].invalidations, 1, 'no readable id means the visit is dropped');
});

test('O: a push that lands before the reply wins, and a stale reply is discarded', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  env.holdTimeouts = true;
  pushHookReady(env);
  pushPageSong(env, { videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);

  env.fireDoc('emptied', media);
  await env.settle(2);
  const first = songQueries(env)[0];
  pushPageSong(env, { videoId: 'song-b', href: 'https://music.youtube.com/' });
  await env.settle(2);
  replyPageSongState(env, { id: first.id, videoId: 'song-a', href: 'https://music.youtube.com/' });
  await env.settle(2);
  assert.deepEqual(
    recorder.instances[0].songIds.at(-1),
    { id: 'song-b', href: 'https://music.youtube.com/' },
    'the push is preserved'
  );
  assert.equal(
    recorder.instances[0].songIds.filter((entry) => entry.id === 'song-a').length,
    1,
    'the stale read never re-adopts the old song'
  );
});

test('H: the stored wheel volume reaches the live player controller, once', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 20 && recorder.instances.length === 0; i++) await env.settle(2);
  await env.settle(6);

  assert.equal(recorder.instances.length, 1, 'one player controller owns the tab');
  assert.deepEqual(
    recorder.instances[0].restoreCalls,
    [20],
    'the stored volume must be handed to the controller that can apply it'
  );

  env.sendRuntime({
    type: 'APPLY_TAB_STATE',
    eligible: true,
    bypass: false,
    settings: { slow: 0.8, reverbIntensity: 0.5, volume: 35 },
  });
  await env.settle(6);
  assert.deepEqual(recorder.instances[0].restoreCalls, [20], 'a push must never re-arm the hand-off');
});

function pushPageSong(env, payload) {
  env.fireWin('message', {
    source: env.sandbox.window,
    origin: 'https://music.youtube.com',
    data: {
      __slra: true,
      type: 'SLRA_SONG',
      token: env.sandbox.__slowedReverbAudioContent.__testGetHookToken(),
      href: 'https://music.youtube.com/watch?v=song-a',
      ...payload,
    },
  });
}

test('J: a recreated controller replays the push with the href it was taken in', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);

  const hrefA = 'https://music.youtube.com/watch?v=song-a';
  pushPageSong(env, { videoId: 'song-a', href: hrefA });
  await env.settle(2);
  assert.deepEqual(
    recorder.instances[0].songIds,
    [{ id: 'song-a', href: hrefA }],
    'the first delivery carries the href the push was taken in'
  );

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(2);
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  await env.settle(6);

  assert.equal(recorder.instances.length, 2, 'a second controller was created');
  assert.deepEqual(
    recorder.instances[1].songIds,
    [{ id: 'song-a', href: hrefA }],
    'the replay must carry the push href, never the URL current at replay time'
  );
});

function volumeSliderTarget() {
  return {
    closest(selector) {
      return String(selector).includes('#volume-slider') ? {} : null;
    },
  };
}

test('K: only a trusted move of the volume slider is a user change', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  const calls = recorder.instances[0].playerVolumeCalls;

  pushPageVolume(env, { volume: 65, reason: 'slider' });
  await env.settle(4);
  assert.deepEqual(calls[0], { percent: 65, user: false }, 'a forged push may adopt the value, never the intent');

  env.fireDoc('input', { closest: () => null }, { isTrusted: true });
  pushPageVolume(env, { volume: 66, reason: 'slider' });
  await env.settle(4);
  assert.deepEqual(calls[1], { percent: 66, user: false }, 'a click elsewhere must not authorise the push');

  env.fireDoc('input', volumeSliderTarget());
  pushPageVolume(env, { volume: 67, reason: 'slider' });
  await env.settle(4);
  assert.deepEqual(calls[2], { percent: 67, user: false }, 'an untrusted slider event is not a gesture');

  env.fireDoc('input', volumeSliderTarget(), { isTrusted: true });
  pushPageVolume(env, { volume: 70, reason: 'slider' });
  await env.settle(4);
  assert.deepEqual(calls[3], { percent: 70, user: true }, 'a real slider move makes the push a user change');
});

test('L: a slow drag keeps its trust alive and an old one expires', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);
  const calls = recorder.instances[0].playerVolumeCalls;

  env.fireDoc('input', volumeSliderTarget(), { isTrusted: true });
  env.advance(2000);
  env.fireDoc('input', volumeSliderTarget(), { isTrusted: true });
  env.advance(2000);
  pushPageVolume(env, { volume: 40, reason: 'slider' });
  await env.settle(4);
  assert.deepEqual(calls[0], { percent: 40, user: true }, 'the drag end is still the user');

  env.advance(3500);
  pushPageVolume(env, { volume: 80, reason: 'slider' });
  await env.settle(4);
  assert.deepEqual(calls[1], { percent: 80, user: false }, 'an expired trust is not a user change');
});

test('I: only a native slider drag outranks a pending restore', async () => {
  const recorder = createPlayerActionsRecorder();
  const env = createContentEnv({
    playerActions: recorder.api,
    runtimeSettings: { slow: 0.8, reverbIntensity: 0.5, volume: 20 },
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  await env.settle(6);

  env.fireDoc('input', volumeSliderTarget(), { isTrusted: true });
  pushPageVolume(env, { volume: 65, reason: 'slider' });
  pushPageVolume(env, { volume: 40, reason: 'poll' });
  await env.settle(4);

  const calls = recorder.instances[0].playerVolumeCalls;
  assert.deepEqual(
    calls,
    [
      { percent: 65, user: true },
      { percent: 40, user: false },
    ],
    'a slider drag is a user change; a poll is only a reading'
  );
});

test('W1: retire unregisters runtime, document and window listeners', async () => {
  const env = createContentEnv();
  await env.settle(4);
  const before = env.counts();
  assert.ok(
    before.runtimeHandlers >= 1 && before.docListeners >= 3 && before.winListeners >= 3,
    'precondition: global listeners registered ' + JSON.stringify(before)
  );

  env.sandbox.__slowedReverbAudioContent.retire();

  const after = env.counts();
  assert.strictEqual(after.runtimeHandlers, 0, 'runtime.onMessage listener removed');
  assert.strictEqual(after.docListeners, 0, 'document listeners removed');
  assert.strictEqual(after.winListeners, 0, 'window listeners removed');
});

test('W2: a retired instance ignores late play, pageshow and runtime refreshes', async () => {
  const env = createContentEnv();
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: attached before retire');
  assert.strictEqual(media.muted, true, 'precondition: muted before retire');

  const messages = [];
  const original = env.sandbox.chrome.runtime.sendMessage;
  env.sandbox.chrome.runtime.sendMessage = async (msg) => {
    messages.push(msg && msg.type);
    return original(msg);
  };
  const dataset = env.sandbox.document.documentElement.dataset;

  env.sandbox.__slowedReverbAudioContent.retire();
  delete dataset.slraToken;
  const mark = messages.length;

  env.fireDoc('play', media);
  env.fireWin('pageshow', {});
  await env.settle(10);

  assert.strictEqual(media.listenerCountFor('ratechange'), 0, 'a late play must not attach media listeners');
  assert.strictEqual(media.playbackRate, 1, 'a late play must not re-attach the element');
  assert.strictEqual(media.muted, false, 'a late play must not re-mute the element');
  assert.strictEqual(
    messages.length,
    mark,
    'no runtime message after teardown: ' + JSON.stringify(messages.slice(mark))
  );
  assert.strictEqual(dataset.slraToken, undefined, 'no page-hook token rewrite after teardown');
});

test('W3: dead-runtime reinjection leaves exactly one active listener set', async () => {
  const env = createContentEnv();
  await env.settle(4);
  const baseline = env.counts();

  env.sandbox.chrome.runtime.id = undefined;
  env.invalidated = true;
  env.getUrlInvalidated = true;
  vm.runInContext(read('shared.js'), env.sandbox, { filename: 'shared.js' });
  vm.runInContext(read('content-script.js'), env.sandbox, { filename: 'content-script.js' });
  await env.settle(4);

  assert.strictEqual(env.counts().runtimeHandlers, baseline.runtimeHandlers, 'one runtime listener');
  assert.strictEqual(env.counts().docListeners, baseline.docListeners, 'one document listener set');
  assert.strictEqual(env.counts().winListeners, baseline.winListeners, 'one window listener set');
});
test('MAJOR2 (vm-stub): a processor failure during deferred teardown resolves to the neutral rate', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached and muted');
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: slowed rate applied');
  const node = env.stats.workletNodes.at(-1);
  assert.ok(node && typeof node.onprocessorerror === 'function', 'precondition: processor hook wired');

  env.holdTimeouts = true;
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 1, reverbIntensity: 0 } });
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: deferred teardown still holds the slowed rate');
  assert.strictEqual(media.muted, true, 'precondition: deferred teardown has not unmuted yet');

  node.onprocessorerror();
  env.holdTimeouts = false;
  env.flushHeldTimeouts();
  await env.settle(10);

  assert.strictEqual(media.playbackRate, 1, 'neutral teardown after a processor failure lands at rate 1, not the stuck slowed rate');
  assert.strictEqual(media.defaultPlaybackRate, 1, 'neutral teardown restores the default rate too');
  assert.strictEqual(media.muted, false, 'the element is unmuted with the graph down');
  assert.strictEqual(env.stats.tracks.at(-1).stopped, true, 'the processor failure stopped the capture');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'a later non-neutral state reattaches instead of stranding on teardownPending');
  assert.strictEqual(media.playbackRate, 0.8, 'the reattach applies the slowed rate again');
});

test('minor4 (vm-stub): the safety poll stops probing capture once the attach budget is spent', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  let captures = 0;
  media.captureStream = () => {
    captures += 1;
    throw new Error('capture blocked');
  };
  env.fireDoc('play', media);
  for (let i = 0; i < 30; i++) await env.settle(2);
  const spent = captures;
  assert.ok(spent >= 10, 'precondition: retries probed capture repeatedly, got ' + spent);

  const poll = env.runIntervalByDelay(5000).entry;
  for (let i = 0; i < 3; i++) {
    poll.cb();
    await env.settle(4);
  }
  assert.strictEqual(captures, spent, 'the safety poll must not re-probe capture after the budget is spent');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, settings: { slow: 0.85, reverbIntensity: 0.5 } });
  await env.settle(4);
  assert.ok(captures > spent, 'a settings change resets the budget and probing resumes');
});

test('MAJOR2 (vm-stub): the attach-success/processor-failure loop is bounded and ends in fallback', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached and muted');
  const buildsAtStart = env.stats.workletNodes.length;
  assert.ok(buildsAtStart >= 1, 'precondition: a graph was built');

  const poll = env.runIntervalByDelay(5000).entry;
  for (let i = 0; i < 6; i++) {
    const node = env.stats.workletNodes.at(-1);
    assert.ok(node && typeof node.onprocessorerror === 'function', 'precondition: processor hook wired on iteration ' + i);
    node.onprocessorerror();
    for (let j = 0; j < 10; j++) await env.settle(2);
    poll.cb();
    for (let j = 0; j < 10; j++) await env.settle(2);
  }

  const builds = env.stats.workletNodes.length - buildsAtStart;
  assert.ok(builds <= 2, 'total graph builds bounded by the reattach budget plus slack; got +' + builds);
  assert.strictEqual(media.muted, false, 'the endpoint is fallback, unmuted');
  assert.strictEqual(media.playbackRate, 0.8, 'the endpoint applies the element rate');
  const status = liveStatus(env);
  assert.ok(status && status.fallbackCount >= 1, 'live status counts the fallback controller');
  assert.strictEqual(status.attachedCount, 0, 'no controller stays attached in the fallback endpoint');
});

test('minor2 (static): the no-audio-track branch unmutes only through enterFallback', () => {
  const src = read('content-script.js');
  const branchStart = src.indexOf('if (!stream.getAudioTracks().length)');
  assert.ok(branchStart !== -1, 'precondition: no-audio-track branch exists');
  const branchEnd = src.indexOf('enterFallback(controller);', branchStart);
  assert.ok(branchEnd !== -1, 'precondition: the branch enters fallback');
  const branch = src.slice(branchStart, branchEnd);
  assert.ok(!/\.muted\s*=\s*false/.test(branch), 'no direct unmute before enterFallback disconnects in the no-track branch');

  const directSites = [...src.matchAll(/\.muted\s*=\s*false/g)].map((match) => match.index);
  const restoreStart = src.indexOf('function restoreMediaPlaybackState(controller)');
  const restoreEnd = src.indexOf('\n  }', restoreStart);
  assert.ok(restoreStart !== -1 && restoreEnd !== -1, 'precondition: teardown restore exists');
  assert.ok(
    directSites.length >= 1 && directSites.every((index) => index > restoreStart && index < restoreEnd),
    'every direct muted=false site is inside teardown-after-disconnect restore; got '
      + directSites.map((index) => src.slice(Math.max(0, index - 40), index + 20).replace(/[\r\n]+/g, ' ')).join(' | ')
  );

  const fallbackStart = src.indexOf('function enterFallback(controller');
  const fallbackEnd = src.indexOf('function exitFallback(controller)', fallbackStart);
  assert.ok(fallbackStart !== -1 && fallbackEnd !== -1, 'precondition: enterFallback body is bounded');
  const fallbackBody = src.slice(fallbackStart, fallbackEnd);
  const stripCommentsStringsAndRegex = (input, preserveStrings = false) => {
    const regexKeywords = new Set(['return', 'typeof', 'case', 'delete', 'void', 'in', 'of', 'instanceof', 'new', 'do', 'else', 'yield', 'await', 'throw']);
    const isIdentChar = (ch) => /[A-Za-z0-9_$]/.test(ch);
    const canStartRegex = (pos) => {
      let j = pos - 1;
      while (j >= 0 && /\s/.test(input[j])) j -= 1;
      if (j < 0) return true;
      const prev = input[j];
      if (prev === ')' || prev === ']' || prev === '}' || prev === '"' || prev === "'" || prev === '`') return false;
      if (prev === '+' || prev === '-') {
        if (input[j - 1] === prev) return false;
        return true;
      }
      if (isIdentChar(prev)) {
        let start = j;
        while (start >= 0 && isIdentChar(input[start])) start -= 1;
        return regexKeywords.has(input.slice(start + 1, j + 1));
      }
      return true;
    };
    let out = '';
    let i = 0;
    const templateStack = [];
    while (i < input.length) {
      const frame = templateStack.at(-1);
      const ch = input[i];
      const next = input[i + 1] || '';
      if (frame && frame.kind === 'template') {
        if (ch === '\\') { out += preserveStrings ? input.slice(i, i + 2) : '  '; i += 2; continue; }
        if (ch === '`') { out += preserveStrings ? '`' : ' '; i += 1; templateStack.pop(); continue; }
        if (ch === '$' && next === '{') { out += preserveStrings ? '${' : '  '; i += 2; templateStack.push({ kind: 'interp', depth: 1 }); continue; }
        out += preserveStrings || ch === '\n' ? ch : ' ';
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        while (i < input.length && input[i] !== '\n') { out += ' '; i += 1; }
        continue;
      }
      if (ch === '/' && next === '*') {
        out += '  ';
        i += 2;
        while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
          out += input[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
        if (i < input.length) { out += '  '; i += 2; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        out += preserveStrings ? ch : ' ';
        i += 1;
        while (i < input.length && input[i] !== ch && input[i] !== '\n') {
          if (input[i] === '\\') { out += preserveStrings ? input.slice(i, i + 2) : '  '; i += 2; continue; }
          out += preserveStrings ? input[i] : ' ';
          i += 1;
        }
        if (i < input.length && input[i] === ch) { out += preserveStrings ? ch : ' '; i += 1; }
        continue;
      }
      if (ch === '`') {
        out += preserveStrings ? '`' : ' ';
        i += 1;
        templateStack.push({ kind: 'template' });
        continue;
      }
      if (ch === '/' && canStartRegex(i)) {
        out += ' ';
        i += 1;
        let inClass = false;
        while (i < input.length && input[i] !== '\n') {
          const rc = input[i];
          if (rc === '\\') { out += '  '; i += 2; continue; }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) { out += ' '; i += 1; break; }
          out += ' ';
          i += 1;
        }
        while (i < input.length && /[A-Za-z]/.test(input[i])) { out += ' '; i += 1; }
        continue;
      }
      if (frame && frame.kind === 'interp') {
        if (ch === '{') { frame.depth += 1; out += ch; i += 1; continue; }
        if (ch === '}') {
          frame.depth -= 1;
          if (frame.depth === 0) { templateStack.pop(); out += ' '; i += 1; continue; }
          out += ch;
          i += 1;
          continue;
        }
      }
      out += ch;
      i += 1;
    }
    return out;
  };
  const extractFunctionDefs = (strippedText) => {
    const defs = [];
    const seenDefs = new Set();
    const skipWs = (index) => {
      let k = index;
      while (k < strippedText.length && /\s/.test(strippedText[k])) k += 1;
      return k;
    };
    const findMatchingParen = (openIndex) => {
      let depth = 0;
      for (let k = openIndex; k < strippedText.length; k += 1) {
        if (strippedText[k] === '(') depth += 1;
        else if (strippedText[k] === ')') {
          depth -= 1;
          if (depth === 0) return k;
        }
      }
      return -1;
    };
    const findBody = (bodyStart) => {
      if (strippedText[bodyStart] === '{') {
        let depth = 0;
        for (let k = bodyStart; k < strippedText.length; k += 1) {
          if (strippedText[k] === '{') depth += 1;
          else if (strippedText[k] === '}') {
            depth -= 1;
            if (depth === 0) return { body: strippedText.slice(bodyStart + 1, k), end: k };
          }
        }
        return null;
      }
      let parenDepth = 0;
      let bracketDepth = 0;
      let braceDepth = 0;
      for (let k = bodyStart; k < strippedText.length; k += 1) {
        const ch = strippedText[k];
        if (ch === '(') parenDepth += 1;
        else if (ch === ')') { if (parenDepth === 0) return { body: strippedText.slice(bodyStart, k), end: k }; parenDepth -= 1; }
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') { if (bracketDepth === 0) return { body: strippedText.slice(bodyStart, k), end: k }; bracketDepth -= 1; }
        else if (ch === '{') braceDepth += 1;
        else if (ch === '}') { if (braceDepth === 0) return { body: strippedText.slice(bodyStart, k), end: k }; braceDepth -= 1; }
        else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && (ch === ';' || ch === '\n' || ch === ',')) {
          return { body: strippedText.slice(bodyStart, k), end: k };
        }
      }
      return { body: strippedText.slice(bodyStart), end: strippedText.length };
    };
    const pushDef = (name, start, bodyStart) => {
      if (bodyStart < 0 || bodyStart >= strippedText.length) return;
      const found = findBody(bodyStart);
      if (!found) return;
      const key = name + '@' + start + '@' + found.end;
      if (seenDefs.has(key)) return;
      seenDefs.add(key);
      defs.push({ name, start, end: found.end, body: found.body });
    };
    const pushParenBody = (name, start, openParen) => {
      const closeParen = findMatchingParen(openParen);
      if (closeParen === -1) return;
      const bodyStart = skipWs(closeParen + 1);
      if (strippedText[bodyStart] === '{') pushDef(name, start, bodyStart);
    };
    for (const match of strippedText.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
      pushParenBody(match[1], match.index, match.index + match[0].length - 1);
    }
    for (const match of strippedText.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\s*(?:[A-Za-z_$][\w$]*\s*)?\(/g)) {
      pushParenBody(match[1], match.index, match.index + match[0].length - 1);
    }
    for (const match of strippedText.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)) {
      const openParen = match.index + match[0].length - 1;
      const closeParen = findMatchingParen(openParen);
      if (closeParen === -1) continue;
      const afterParen = skipWs(closeParen + 1);
      if (strippedText.startsWith('=>', afterParen)) pushDef(match[1], match.index, skipWs(afterParen + 2));
    }
    for (const match of strippedText.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/g)) {
      pushDef(match[1], match.index, skipWs(match.index + match[0].length));
    }
    const methodKeywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'delete', 'void', 'in', 'of', 'instanceof', 'else', 'do', 'yield', 'await', 'function', 'with']);
    for (const match of strippedText.matchAll(/(?:^|[\{,;}])\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (methodKeywords.has(match[1])) continue;
      pushParenBody(match[1], match.index, match.index + match[0].length - 1);
    }
    const pushArrowAfterParens = (name, start, openParen) => {
      const closeParen = findMatchingParen(openParen);
      if (closeParen === -1) return;
      const afterParen = skipWs(closeParen + 1);
      if (strippedText.startsWith('=>', afterParen)) pushDef(name, start, skipWs(afterParen + 2));
    };
    for (const match of strippedText.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?\(/g)) {
      pushArrowAfterParens(match[1], match.index, match.index + match[0].length - 1);
    }
    for (const match of strippedText.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/g)) {
      pushDef(match[1], match.index, skipWs(match.index + match[0].length));
    }
    for (const match of strippedText.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?function\s*(?:[A-Za-z_$][\w$]*\s*)?\(/g)) {
      pushParenBody(match[1], match.index, match.index + match[0].length - 1);
    }
    for (const match of strippedText.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)) {
      pushArrowAfterParens(match[1], match.index, match.index + match[0].length - 1);
    }
    for (const match of strippedText.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/g)) {
      pushDef(match[1], match.index, skipWs(match.index + match[0].length));
    }
    for (const match of strippedText.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\s*(?:[A-Za-z_$][\w$]*\s*)?\(/g)) {
      pushParenBody(match[1], match.index, match.index + match[0].length - 1);
    }
    return defs;
  };
  const calledNamesIn = (body) => {
    const names = new Set();
    for (const match of body.matchAll(/(?:[A-Za-z_$][\w$]*\s*\.\s*)*([A-Za-z_$][\w$]*)\s*\(/g)) names.add(match[1]);
    return names;
  };
  const isProvablyTrueMutedValue = (valueText) => {
    if (/^true\s*(?:;|,|\)|\]|$)/m.test(valueText)) return true;
    if (/^!\s*false\s*(?:;|,|\)|\]|$)/m.test(valueText)) return true;
    return false;
  };
  const mutedAssignmentsIn = (text) => {
    const assignments = [];
    for (const match of text.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g)) {
      if (!/muted/i.test(match[1])) continue;
      assignments.push({ index: match.index, valueText: text.slice(match.index + match[0].length) });
    }
    for (const match of text.matchAll(/\[\s*(['"`])([^'"`]*)\1\s*\]\s*=(?![=>])\s*/g)) {
      if (!/muted/i.test(match[2])) continue;
      assignments.push({ index: match.index, valueText: text.slice(match.index + match[0].length) });
    }
    for (const match of text.matchAll(/(?:^|[^\w$.'`])(muted)\s*=(?![=>])\s*/gi)) {
      assignments.push({ index: match.index + match[0].indexOf(match[1]), valueText: text.slice(match.index + match[0].length) });
    }
    return assignments;
  };
  const hasUnmutingMutedAssignment = (text) => (
    mutedAssignmentsIn(text).some((assignment) => !isProvablyTrueMutedValue(assignment.valueText))
  );
  const computeUnmutingNames = (allDefs) => {
    const unmuting = new Set();
    const callsByDef = allDefs.map((def) => calledNamesIn(def.body));
    allDefs.forEach((def) => {
      if (hasUnmutingMutedAssignment(def.rawText || def.body)) unmuting.add(def.name);
    });
    let changed = true;
    while (changed) {
      changed = false;
      allDefs.forEach((def, index) => {
        if (unmuting.has(def.name)) return;
        for (const called of callsByDef[index]) {
          if (unmuting.has(called)) {
            unmuting.add(def.name);
            changed = true;
            break;
          }
        }
      });
    }
    return unmuting;
  };
  const preservedSrc = stripCommentsStringsAndRegex(src, true);
  const fileDefs = extractFunctionDefs(stripCommentsStringsAndRegex(src)).map((def) => ({
    ...def,
    rawText: preservedSrc.slice(def.start, def.end + 1),
  }));
  const unmuteAfterDisconnects = (body, extraDefs = '') => {
    const stripped = stripCommentsStringsAndRegex(body);
    const preservedBody = stripCommentsStringsAndRegex(body, true);
    const withRawText = (defs, preservedText) => defs.map((def) => ({
      ...def,
      rawText: preservedText.slice(def.start, def.end + 1),
    }));
    const inlineDefs = withRawText(extractFunctionDefs(stripped), preservedBody);
    const extraDefList = extraDefs
      ? withRawText(extractFunctionDefs(stripCommentsStringsAndRegex(extraDefs)), stripCommentsStringsAndRegex(extraDefs, true))
      : [];
    const helperNames = computeUnmutingNames([...fileDefs, ...extraDefList, ...inlineDefs]);
    const excludedRanges = [];
    for (const def of inlineDefs) {
      if (!helperNames.has(def.name)) continue;
      if (!/disconnectNode\s*\(|\.disconnect\s*\(/.test(def.body)) excludedRanges.push([def.start, def.end]);
    }
    const inExcluded = (index) => excludedRanges.some(([start, end]) => index >= start && index <= end);
    const disconnects = [...stripped.matchAll(/disconnectNode\s*\(|\.disconnect\s*\(/g)].map((match) => match.index).filter((index) => !inExcluded(index));
    if (disconnects.length < 1) return false;
    const unmutes = new Set();
    for (const assignment of mutedAssignmentsIn(preservedBody)) {
      if (isProvablyTrueMutedValue(assignment.valueText)) continue;
      if (!inExcluded(assignment.index)) unmutes.add(assignment.index);
    }
    for (const match of stripped.matchAll(/(?:[A-Za-z_$][\w$]*\s*\.\s*)*([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (inExcluded(match.index)) continue;
      if (/function\s+(?:async\s+)?$/.test(stripped.slice(0, match.index))) continue;
      if (/mute/i.test(match[1]) || helperNames.has(match[1])) unmutes.add(match.index);
    }
    return unmutes.size >= 1 && Math.min(...unmutes) > Math.max(...disconnects);
  };
  assert.ok(
    unmuteAfterDisconnects(fallbackBody),
    'the earliest unmute-shaped operation in enterFallback is after the earliest graph disconnect'
  );
  const helperFixture = [
    'function enterFallback(controller) {',
    '  unmuteMedia(controller, false);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(helperFixture),
    'the predicate catches a helper-mediated unmute placed before the disconnects'
  );
  const unmuteLine = fallbackBody.match(/[^\r\n]*setMuted\([^)]*,\s*false\s*\)[^\r\n]*\r?\n/);
  assert.ok(unmuteLine, 'precondition: enterFallback has a setMuted(..., false) line to reorder');
  const reordered = fallbackBody.replace(unmuteLine[0], '').replace(
    /(disconnectNode\()/,
    unmuteLine[0].trimStart() + '    $1'
  );
  assert.ok(reordered !== fallbackBody, 'precondition: the reordered fixture differs from the real body');
  assert.ok(!unmuteAfterDisconnects(reordered), 'the static predicate catches an unmute moved above the disconnects');

  const aliasedFixture = [
    'function enterFallback(controller) {',
    '  unmuteMedia(controller, 0);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(aliasedFixture),
    'the predicate catches an aliased mute-named call with a non-false argument before the disconnects'
  );
  const variableArgFixture = [
    'function enterFallback(controller, value) {',
    '  setMuted(controller, value);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(variableArgFixture),
    'the predicate catches a variable-argument mute call before the disconnects'
  );
  const directAssignFixture = [
    'function enterFallback(controller, value) {',
    '  controller.media.muted = value;',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(directAssignFixture),
    'the predicate catches any direct muted assignment before the disconnects'
  );
  const computedMemberHoldFixture = [
    'function enterFallback(controller) {',
    "  controller.media['muted'] = false;",
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(computedMemberHoldFixture),
    'HOLD MAJOR3: a computed-member muted unmute before the disconnects fails'
  );
  const negatedBareHoldFixture = [
    'function helperRestore(controller) {',
    '  muted = !1;',
    '}',
    'function enterFallback(controller) {',
    '  helperRestore(controller);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(negatedBareHoldFixture),
    'HOLD MAJOR3: a bare muted = !1 in a non-mute-named helper before the disconnects fails'
  );
  const variableBareHoldFixture = [
    'function helperRestore(controller, isMuted) {',
    '  muted = isMuted;',
    '}',
    'function enterFallback(controller) {',
    '  helperRestore(controller, false);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(variableBareHoldFixture),
    'HOLD MAJOR3: a bare muted = variable in a non-mute-named helper before the disconnects fails'
  );
  const propArrowDefs = '{ restoreLikeProp: (c) => { c.media.muted = false; } };';
  const propArrowHoldFixture = [
    'function enterFallback(controller) {',
    '  restoreLikeProp(controller);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(propArrowHoldFixture, propArrowDefs),
    'HOLD MINOR1: a property-value arrow helper with a muted assignment before the disconnects fails'
  );
  const memberArrowDefs = 'obj.restoreLikeMember = (c) => { c.media.muted = false; };';
  const memberArrowHoldFixture = [
    'function enterFallback(controller) {',
    '  restoreLikeMember(controller);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(memberArrowHoldFixture, memberArrowDefs),
    'HOLD MINOR1: a member-assignment arrow helper with a muted assignment before the disconnects fails'
  );
  const negatedTrueHoldFixture = [
    'function enterFallback(controller) {',
    '  muted = !true;',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(negatedTrueHoldFixture),
    'HOLD MAJOR3: a bare muted = !true unmute before the disconnects fails'
  );
  const ternaryHoldFixture = [
    'function enterFallback(controller, flag) {',
    '  muted = flag ? true : false;',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(ternaryHoldFixture),
    'HOLD MAJOR3: a bare muted ternary with a false branch before the disconnects fails'
  );
  const bareAfterHoldFixture = [
    'function enterFallback(controller) {',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '  muted = !1;',
    '}',
  ].join('\n');
  assert.ok(
    unmuteAfterDisconnects(bareAfterHoldFixture),
    'HOLD MAJOR3: a bare muted = !1 after all disconnects passes'
  );
  const commentedRealBody = fallbackBody.replace(
    /(disconnectNode\()/,
    '// setMuted(controller, false); controller.media.muted = false;\n    $1'
  );
  assert.ok(commentedRealBody !== fallbackBody, 'precondition: the commented fixture differs from the real body');
  assert.ok(
    unmuteAfterDisconnects(commentedRealBody),
    'a comment naming a mute call before the disconnects does not fail the real body'
  );
  const stringFixture = [
    'function enterFallback(controller) {',
    '  const label = "setMuted(controller, false)";',
    '  disconnectNode(controller.source);',
    '  restoreMediaPlaybackState(controller);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    unmuteAfterDisconnects(stringFixture),
    'a string naming a mute call before the disconnects does not count, and restore after disconnects is legitimate'
  );
  const withRestore = fallbackBody.replace(
    /(disconnectNode\(controller\.dattorroNode\);)/,
    '$1\n    restoreMediaPlaybackState(controller);'
  );
  assert.ok(withRestore !== fallbackBody, 'precondition: the restore fixture differs from the real body');
  assert.ok(
    unmuteAfterDisconnects(withRestore),
    'restoreMediaPlaybackState called from enterFallback after the disconnects passes'
  );

  const sandwichFixture = [
    'function enterFallback(controller) {',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '  disconnectNode(controller.dryGain);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(sandwichFixture),
    'MAJOR3: an unmute between two disconnects fails; every disconnect precedes any unmute'
  );

  const restoreBeforeFixture = [
    'function enterFallback(controller) {',
    '  restoreMediaPlaybackState(controller);',
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(restoreBeforeFixture),
    'MAJOR4: restoreMediaPlaybackState before the disconnects is an unmute site at the call position'
  );

  const extraHelperDefs = 'function restoreLikePlayback(controller) { controller.media.muted = false; }';
  const helperBeforeFixture = [
    'function enterFallback(controller) {',
    '  restoreLikePlayback(controller);',
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(helperBeforeFixture, extraHelperDefs),
    'MAJOR4: a file-local helper whose body sets muted=false called before the disconnects fails'
  );
  const helperAfterFixture = helperBeforeFixture
    .replace('  restoreLikePlayback(controller);\n', '')
    .replace('  setMuted(controller, false);', '  restoreLikePlayback(controller);\n  setMuted(controller, false);');
  assert.ok(helperAfterFixture !== helperBeforeFixture, 'precondition: the helper-after fixture differs from the helper-before fixture');
  assert.ok(
    unmuteAfterDisconnects(helperAfterFixture, extraHelperDefs),
    'MAJOR4: the same muted=false helper called after all disconnects passes'
  );

  const inlineHelperDefs = 'function inlineRestore(controller) { controller.media.muted = false; }';
  const inlineBeforeFixture = inlineHelperDefs + '\n' + helperBeforeFixture.replace('restoreLikePlayback', 'inlineRestore');
  assert.ok(
    !unmuteAfterDisconnects(inlineBeforeFixture),
    'MAJOR4: an inline muted=false helper called before the disconnects fails'
  );
  const inlineAfterFixture = inlineBeforeFixture
    .replace('  inlineRestore(controller);\n', '')
    .replace('  setMuted(controller, false);', '  inlineRestore(controller);\n  setMuted(controller, false);');
  assert.ok(inlineAfterFixture !== inlineBeforeFixture, 'precondition: the inline-after fixture differs from the inline-before fixture');
  assert.ok(
    unmuteAfterDisconnects(inlineAfterFixture),
    'MAJOR4: an inline muted=false helper called after all disconnects passes'
  );

  const templateFixture = [
    'function enterFallback(controller) {',
    '  const label = `state ${ { value: setMuted(controller, false) }.value } end`;',
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(templateFixture),
    'MINOR1: an unmute inside a template interpolation before the disconnects is code and fails'
  );

  const regexFixture = [
    'function enterFallback(controller) {',
    '  const pattern = /"muted=false setMuted(controller, false)/;',
    "  const quotePattern = /[\'\"]muted=false/;",
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    unmuteAfterDisconnects(regexFixture),
    'MINOR1: a regex literal holding a quote and mute text before the disconnects is not code'
  );

  const divisionFixture = [
    'function enterFallback(controller, total, count) {',
    '  const pacing = total / count;',
    '  setMuted(controller, false);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(divisionFixture),
    'MINOR1: a division slash does not hide the unmute code that follows it'
  );

  const postfixDivisionFixture = [
    'function enterFallback(controller) {',
    '  let i = 0; i++ / 2; setMuted(controller, false);',
    '  disconnectNode(controller.source);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(postfixDivisionFixture),
    'MINOR1: postfix ++ before a slash is division, so the same-line unmute before the disconnects fails'
  );
  const postfixDecrementFixture = postfixDivisionFixture.replace('i++ / 2', 'i-- / 2');
  assert.ok(postfixDecrementFixture !== postfixDivisionFixture, 'precondition: decrement fixture differs');
  assert.ok(
    !unmuteAfterDisconnects(postfixDecrementFixture),
    'MINOR1: postfix -- before a slash is division, so the same-line unmute before the disconnects fails'
  );

  const wrapperDefs = [
    'function handoffPlayback(controller) { restoreMediaPlaybackState(controller); }',
    'function handoffAgain(controller) { handoffPlayback(controller); }',
    'function handoffMuted(controller) { setMuted(controller, false); }',
  ].join('\n');
  const wrapperBeforeFixture = [
    'function enterFallback(controller) {',
    '  handoffAgain(controller);',
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(wrapperBeforeFixture, wrapperDefs),
    'MAJOR1: a transitive wrapper -> restoreMediaPlaybackState helper called before the disconnects fails'
  );
  const wrapperAfterFixture = wrapperBeforeFixture
    .replace('  handoffAgain(controller);\n', '')
    .replace('  setMuted(controller, false);', '  handoffAgain(controller);\n  setMuted(controller, false);');
  assert.ok(wrapperAfterFixture !== wrapperBeforeFixture, 'precondition: wrapper-after fixture differs');
  assert.ok(
    unmuteAfterDisconnects(wrapperAfterFixture, wrapperDefs),
    'MAJOR1: the same transitive wrapper called after all disconnects passes'
  );
  const mutedWrapperBeforeFixture = wrapperBeforeFixture.replace('handoffAgain', 'handoffMuted');
  assert.ok(
    !unmuteAfterDisconnects(mutedWrapperBeforeFixture, wrapperDefs),
    'MAJOR1: a wrapper calling setMuted before the disconnects fails transitively'
  );

  const helperForms = [
    ['single-parameter arrow', 'const sneakA = c => { c.media.muted = false; };', 'sneakA'],
    ['parenthesised arrow', 'const sneakB = (c) => { c.media.muted = false; };', 'sneakB'],
    ['arrow with a default containing a close paren', 'const sneakC = (c = f(1)) => { c.media.muted = false; };', 'sneakC'],
    ['expression-body arrow', 'const sneakD = (c) => c.media.muted = false;', 'sneakD'],
    ['single-parameter expression-body arrow', 'const sneakE = c => c.media.muted = false;', 'sneakE'],
    ['object method', 'const sneakF = { sneakMethod(c) { c.media.muted = false; } };', 'sneakMethod'],
    ['async object method', 'const sneakG = { async sneakAsync(c) { c.media.muted = false; } };', 'sneakAsync'],
    ['function declaration with a default containing a close paren', 'function sneakH(c = f(1)) { c.media.muted = false; }', 'sneakH'],
  ];
  for (const [label, defs, callName] of helperForms) {
    const beforeFixture = [
      'function enterFallback(controller) {',
      '  ' + callName + '(controller);',
      '  disconnectNode(controller.source);',
      '  disconnectNode(controller.dryGain);',
      '  setMuted(controller, false);',
      '}',
    ].join('\n');
    assert.ok(
      !unmuteAfterDisconnects(beforeFixture, defs),
      'MINOR2: a ' + label + ' helper called before the disconnects fails'
    );
    const afterFixture = [
      'function enterFallback(controller) {',
      '  disconnectNode(controller.source);',
      '  disconnectNode(controller.dryGain);',
      '  ' + callName + '(controller);',
      '  setMuted(controller, false);',
      '}',
    ].join('\n');
    assert.ok(
      unmuteAfterDisconnects(afterFixture, defs),
      'MINOR2: a ' + label + ' helper called after all disconnects passes'
    );
  }

  const major3Forms = [
    ['computed-member muted assignment helper', "function sneakComputed(c) { c.media['muted'] = false; }", 'sneakComputed(controller);'],
    ['double-quoted computed-member muted assignment helper', 'function sneakComputedDq(c) { c.media["muted"] = false; }', 'sneakComputedDq(controller);'],
    ['template-literal computed-member muted assignment helper', 'function sneakComputedTpl(c) { c.media[`muted`] = false; }', 'sneakComputedTpl(controller);'],
    ['negated muted assignment in a non-mute-named helper', 'function sneakNegated(c) { c.media.muted = !1; }', 'sneakNegated(controller);'],
    ['variable muted assignment in a non-mute-named helper', 'function sneakVariable(c, value) { c.media.muted = value; }', 'sneakVariable(controller, false);'],
    ['ternary muted assignment with a false branch in a non-mute-named helper', 'function sneakTernary(c, flag) { c.media.muted = flag ? true : false; }', 'sneakTernary(controller, true);'],
  ];
  for (const [label, defs, call] of major3Forms) {
    const beforeFixture = [
      'function enterFallback(controller) {',
      '  ' + call,
      '  disconnectNode(controller.source);',
      '  disconnectNode(controller.dryGain);',
      '  setMuted(controller, false);',
      '}',
    ].join('\n');
    assert.ok(
      !unmuteAfterDisconnects(beforeFixture, defs),
      'MAJOR3: a ' + label + ' called before the disconnects fails'
    );
    const afterFixture = [
      'function enterFallback(controller) {',
      '  disconnectNode(controller.source);',
      '  disconnectNode(controller.dryGain);',
      '  ' + call,
      '  setMuted(controller, false);',
      '}',
    ].join('\n');
    assert.ok(
      unmuteAfterDisconnects(afterFixture, defs),
      'MAJOR3: a ' + label + ' called after all disconnects passes'
    );
  }

  const directComputedBefore = [
    'function enterFallback(controller) {',
    "  controller.media['muted'] = false;",
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    !unmuteAfterDisconnects(directComputedBefore),
    'MAJOR3: a direct computed-member muted assignment before the disconnects fails'
  );
  const directComputedAfter = [
    'function enterFallback(controller) {',
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    "  controller.media['muted'] = false;",
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    unmuteAfterDisconnects(directComputedAfter),
    'MAJOR3: a direct computed-member muted assignment after all disconnects passes'
  );

  const onlyMutesDefs = 'function applyPlaybackState(c) { c.media.muted = true; }';
  const mutesBeforeFixture = [
    'function enterFallback(controller) {',
    '  applyPlaybackState(controller);',
    '  disconnectNode(controller.source);',
    '  disconnectNode(controller.dryGain);',
    '  setMuted(controller, false);',
    '}',
  ].join('\n');
  assert.ok(
    unmuteAfterDisconnects(mutesBeforeFixture, onlyMutesDefs),
    'MAJOR3: a helper assigning only muted=true before the disconnects is muting, not an unmute site'
  );

  const minor1Forms = [
    ['property-value arrow helper', 'const sneakHolder = { sneakProp: (c) => { c.media.muted = false; } };', 'sneakProp(controller);'],
    ['property-value function helper', 'const sneakHolderFn = { sneakPropFn: function (c) { c.media.muted = false; } };', 'sneakPropFn(controller);'],
    ['member-assignment arrow helper', 'const sneakObj = {}; sneakObj.sneakMem = (c) => { c.media.muted = false; };', 'sneakObj.sneakMem(controller);'],
    ['member-assignment function helper', 'const sneakObjFn = {}; sneakObjFn.sneakMemFn = function (c) { c.media.muted = false; };', 'sneakObjFn.sneakMemFn(controller);'],
  ];
  for (const [label, defs, call] of minor1Forms) {
    const beforeFixture = [
      'function enterFallback(controller) {',
      '  ' + call,
      '  disconnectNode(controller.source);',
      '  disconnectNode(controller.dryGain);',
      '  setMuted(controller, false);',
      '}',
    ].join('\n');
    assert.ok(
      !unmuteAfterDisconnects(beforeFixture, defs),
      'MINOR1: a ' + label + ' called before the disconnects fails'
    );
    const afterFixture = [
      'function enterFallback(controller) {',
      '  disconnectNode(controller.source);',
      '  disconnectNode(controller.dryGain);',
      '  ' + call,
      '  setMuted(controller, false);',
      '}',
    ].join('\n');
    assert.ok(
      unmuteAfterDisconnects(afterFixture, defs),
      'MINOR1: a ' + label + ' called after all disconnects passes'
    );
  }

});

test('MAJOR1 (content bootstrap): a stale runtime response is never applied and one retry carries the newest state', async () => {
  const env = createContentEnv({
    runtimeResponses: [
      { ok: false, error: 'stale', bypass: true, settings: { slow: 0.55, reverbIntensity: 0.5 } },
      { ok: true, eligible: true, bypass: false, settings: { slow: 0.85, reverbIntensity: 0.5 } },
    ],
  });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.85; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.85, 'the retried newest runtime state is applied, never the stale payload');
  assert.notStrictEqual(media.playbackRate, 0.55, 'the stale payload rate is never applied');
});

test('MAJOR1 (vm-stub order): teardownController disconnects the graph source before the restore unmute', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached element is muted');
  const disconnectsAtUnmute = [];
  let mutedValue = media.muted;
  Object.defineProperty(media, 'muted', {
    configurable: true,
    get() { return mutedValue; },
    set(value) {
      mutedValue = Boolean(value);
      if (mutedValue === false) disconnectsAtUnmute.push(env.stats.disconnects);
    },
  });
  const disconnectsBefore = env.stats.disconnects;
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.8, reverbIntensity: 0.5 } });
  for (let i = 0; i < 30 && media.muted !== false; i++) await env.settle(2);
  assert.strictEqual(media.muted, false, 'bypass teardown hands the element back unmuted');
  assert.ok(env.stats.disconnects > disconnectsBefore, 'teardown disconnects the graph source');
  assert.ok(
    disconnectsAtUnmute.length >= 1 && disconnectsAtUnmute[0] > disconnectsBefore,
    'the first restore unmute happens only after a graph disconnect; got ' + JSON.stringify(disconnectsAtUnmute)
  );
});

test('MAJOR3 (vm-stub sequence): a lower buildSequence state never overrides a newer applied state', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: initial rate applied');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: 5, settings: { slow: 0.9, reverbIntensity: 0.5 } });
  for (let i = 0; i < 40 && media.playbackRate !== 0.9; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.9, 'sequence 5 state is applied');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: 3, settings: { slow: 0.55, reverbIntensity: 0.5 } });
  for (let i = 0; i < 10; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.9, 'lower sequence 3 never overrides applied sequence 5');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: 6, settings: { slow: 0.85, reverbIntensity: 0.5 } });
  for (let i = 0; i < 40 && media.playbackRate !== 0.85; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.85, 'newer sequence 6 applies');
});

test('MINOR3 (vm-stub): TOGGLE_CHANGED for another site or an ok:false payload never flips bypass', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'precondition: attached element is muted');

  env.sendRuntime({ type: 'TOGGLE_CHANGED', siteKey: 'other.example', enabled: false });
  for (let i = 0; i < 10; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'another-site toggle never flips this document bypass');

  env.sendRuntime({ type: 'TOGGLE_CHANGED', ok: false, siteKey: 'music.youtube.com', enabled: false });
  for (let i = 0; i < 10; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'an ok:false toggle payload never flips bypass');

  env.sendRuntime({ type: 'TOGGLE_CHANGED', siteKey: 'music.youtube.com', enabled: false });
  for (let i = 0; i < 40 && media.muted !== false; i++) await env.settle(2);
  assert.strictEqual(media.muted, false, 'own-site toggle flips bypass and tears down');

  env.sendRuntime({ type: 'TOGGLE_CHANGED', siteKey: 'other.example', enabled: true });
  for (let i = 0; i < 10; i++) await env.settle(2);
  assert.strictEqual(media.muted, false, 'another-site re-enable never flips this document back');

  env.sendRuntime({ type: 'TOGGLE_CHANGED', enabled: true });
  for (let i = 0; i < 40 && media.muted !== true; i++) await env.settle(2);
  assert.strictEqual(media.muted, true, 'a missing-siteKey legacy toggle is accepted when the message carries no site context');
});

test('MAJOR1 (vm-stub restart epoch): a post-restart epoch sequence applies and a stale pre-restart sequence is dropped', async () => {
  const env = createContentEnv({ runtimeSettings: { slow: 0.8, reverbIntensity: 0.5 } });
  const media = env.addMedia(false);
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && media.playbackRate !== 0.8; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.8, 'precondition: initial rate applied');

  const sequenced = (epochMs, counter) => epochMs * 1000 + counter;
  const epochMs = 1767225600000;

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: sequenced(epochMs, 5), settings: { slow: 0.9, reverbIntensity: 0.5 } });
  for (let i = 0; i < 40 && media.playbackRate !== 0.9; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.9, 'pre-restart epoch sequence 5 applies');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: sequenced(epochMs + 250, 1), settings: { slow: 0.85, reverbIntensity: 0.5 } });
  for (let i = 0; i < 40 && media.playbackRate !== 0.85; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.85, 'post-restart epoch counter 1 applies, never dropped for restarting at 1');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: sequenced(epochMs, 9), settings: { slow: 0.55, reverbIntensity: 0.5 } });
  for (let i = 0; i < 10; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.85, 'a stale pre-restart payload never overrides the post-restart state');

  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: false, buildSequence: sequenced(epochMs + 250, 2), settings: { slow: 0.7, reverbIntensity: 0.5 } });
  for (let i = 0; i < 40 && media.playbackRate !== 0.7; i++) await env.settle(2);
  assert.strictEqual(media.playbackRate, 0.7, 'the next post-restart sequence applies');
});
