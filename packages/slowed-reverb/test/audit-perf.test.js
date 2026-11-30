'use strict';

/* global require, __dirname, global, module */


const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PKG = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(PKG, name), 'utf8');

function loadWorklet(sr, mathStub) {
  const src = read('dattorro-worklet.js');
  const factory = new Function(
    'sampleRate',
    'AudioWorkletProcessor',
    'registerProcessor',
    'Math',
    src + '\nreturn { DattorroReverbProcessor, DelayLine };'
  );
  let registered = null;
  const Base = class {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
    }
  };
  const mod = factory(sr, Base, (name, cls) => {
    void name;
    registered = cls;
  }, mathStub || Math);
  return { Cls: registered || mod.DattorroReverbProcessor, DelayLine: mod.DelayLine, src };
}

function pumpWorklet(Cls, seconds, params, fill, perBlock) {
  const sr = 44100;
  const total = Math.floor(sr * seconds);
  const p = new Cls();
  if (params) p.handleMessage({ type: 'setParams', params });
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  const oL = new Float32Array(128);
  const oR = new Float32Array(128);
  let nonzero = 0;
  for (let start = 0; start < total; start += 128) {
    const n = Math.min(128, total - start);
    L.fill(0);
    R.fill(0);
    if (fill) fill(L, R, start);
    oL.fill(0);
    oR.fill(0);
    p.process([[L], [R]], [[oL], [oR]]);
    for (let i = 0; i < n; i++) {
      if (oL[i] !== 0 || oR[i] !== 0) nonzero++;
    }
    if (perBlock) perBlock(p, oL, oR);
  }
  return { p, nonzero };
}

function hashFloats(buf) {
  let h = 0x811c9dc5;
  const words = new Uint32Array(buf.length);
  const view = new Float32Array(words.buffer);
  view.set(buf);
  for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i], 0x01000193) >>> 0;
  return h >>> 0;
}

test('F1: a dry worklet spends zero samples inside the Dattorro loop', () => {
  const { Cls } = loadWorklet(44100);
  let calls = 0;
  for (const name of ['allpassAp', 'allpassDL', 'allpassMod']) {
    const original = Cls.prototype[name];
    Cls.prototype[name] = function (...args) {
      calls++;
      return original.apply(this, args);
    };
  }
  const run = pumpWorklet(Cls, 1, { wetGain: 0 }, (L, R) => {
    L.fill(0.2);
    R.fill(0.2);
  });
  assert.strictEqual(run.nonzero, 0, 'a neutral mix must write silence');
  assert.strictEqual(calls, 0, 'dry samples must not run the tank (baseline 264192 allpass calls/s)');
});

test('F4: a silent dry tank does not rescan every delay buffer', () => {
  let absCalls = 0;
  const mathStub = Object.create(Math);
  mathStub.abs = (x) => {
    absCalls++;
    return Math.abs(x);
  };
  const { Cls } = loadWorklet(44100, mathStub);
  let flushes = 0;
  const originalFlush = Cls.prototype.flushDenormals;
  Cls.prototype.flushDenormals = function () {
    flushes++;
    return originalFlush.call(this);
  };
  pumpWorklet(Cls, 1, { wetGain: 0 }, (L, R) => {
    L.fill(0.2);
    R.fill(0.2);
  });
  assert.ok(flushes <= 1, 'dry flush must stop after one clean-up (baseline 5 flushes/s)');
  assert.ok(absCalls < 10000, 'dry flush must not scan ~200k words/s (got ' + absCalls + ')');
});

test('F9: wet output has no per-sample string-keyed tap lookups', () => {
  const { Cls, DelayLine, src } = loadWorklet(44100);
  let lookups = 0;
  const original = DelayLine.prototype.readTap;
  if (typeof original === 'function') {
    DelayLine.prototype.readTap = function (t, name) {
      lookups++;
      return original.call(this, t, name);
    };
  }
  let hash = 0;
  let samples = 0;
  pumpWorklet(Cls, 0.5, { wetGain: 0.5, decay: 0.3, damping: 0.6 }, (L, R, start) => {
    for (let i = 0; i < L.length; i++) {
      const v = 0.3 * Math.sin((2 * Math.PI * 440 * (start + i)) / 44100);
      L[i] = v;
      R[i] = v;
    }
  }, (p, oL, oR) => {
    samples += oL.length;
    hash = (hash + hashFloats(oL) + hashFloats(oR)) >>> 0;
  });
  console.log('     wet 0.5 s checksum: ' + hash + ' over ' + samples + ' samples; string tap lookups: ' + lookups);
  assert.strictEqual(hash, 2473529183, 'the hoisted taps must be bit-identical to the old string-keyed reads');
  assert.strictEqual(lookups, 0, 'tap offsets must be hoisted (baseline 14 lookups/sample)');
  assert.doesNotMatch(src, /readTap\(this\.t,\s*'/);
});

function isMediaNodeHarness() {
  const src = read('content-script.js');
  const start = src.indexOf('const MEDIA_HOST_SELECTOR =');
  const end = src.indexOf('function ensureSafetyPoll() {');
  assert.ok(start >= 0 && end > start, 'media-predicate boundaries must exist');
  const chunk = src.slice(start, end);
  class HTMLMediaElement {}
  const factory = new Function('HTMLMediaElement', chunk + '\nreturn { isMediaNode, isMediaMutation };');
  return factory(HTMLMediaElement);
}

test('F2: leaves and Text nodes never trigger a media subtree scan', () => {
  const { isMediaMutation } = isMediaNodeHarness();
  const calls = { qsa: 0, matches: 0 };
  const node = (tag, opts) => ({
    nodeType: opts.text ? 3 : 1,
    tagName: tag,
    querySelectorAll() {
      calls.qsa++;
      return opts.media ? [{}] : [];
    },
    querySelector() {
      return opts.media ? {} : null;
    },
    matches() {
      calls.matches++;
      return Boolean(opts.host);
    },
  });
  const nodes = [
    node('#text', { text: true, media: true }),
    node('DIV', {}),
    node('SPAN', {}),
    node('YT-FORMATTED-TEXT', {}),
    node('YTMUSIC-PLAYER-BAR', { host: true, media: true }),
  ];
  const fired = isMediaMutation([{ addedNodes: nodes, removedNodes: [] }]);
  assert.strictEqual(fired, true, 'a media-bearing player container must still trigger a scan');
  console.log('     subtree scans for 5 mixed nodes: ' + calls.qsa + ' (baseline 5)');
  assert.ok(calls.qsa <= 2, 'only media-bearing containers may be subtree-scanned (baseline 5)');
  const leaves = isMediaMutation([{ addedNodes: nodes.slice(0, 4), removedNodes: [] }]);
  assert.strictEqual(leaves, false, 'text and leaves alone are not a media mutation');
});

function loadPageHook(opts) {
  const posted = [];
  const docListeners = [];
  const winListeners = [];
  const players = opts.players || [];
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    String,
    Number,
    Object,
    Boolean,
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
  };
  sandbox.window = {
    postMessage(msg) {
      posted.push(msg);
    },
    addEventListener(type, fn) {
      winListeners.push({ type, fn });
    },
  };
  sandbox.document = {
    documentElement: { dataset: { slraToken: 'token' } },
    visibilityState: 'visible',
    addEventListener(type, fn) {
      docListeners.push({ type, fn });
    },
    querySelector: () => players[0] || null,
    querySelectorAll: () => players,
  };
  sandbox.location = { href: 'https://music.youtube.com/watch?v=page', origin: 'https://music.youtube.com' };
  vm.createContext(sandbox);
  vm.runInContext(read('page-hook.js'), sandbox, { filename: 'page-hook.js' });
  return {
    posted,
    fireDoc(type) {
      for (const entry of docListeners) if (entry.type === type) entry.fn({ target: null });
    },
    fireWin(type) {
      for (const entry of winListeners) if (entry.type === type) entry.fn({});
    },
  };
}

function songs(env) {
  return env.posted.filter((m) => m && m.type === 'SLRA_SONG');
}

test('F3: a miniplayer keeps song identity when #movie_player count is two', () => {
  const main = {
    getVideoData: () => ({ video_id: 'main-song', title: 'Main' }),
    getClientRects: () => [],
  };
  const mini = {
    getVideoData: () => ({ video_id: 'mini-song', title: 'Mini' }),
    getClientRects: () => [{}],
  };
  const env = loadPageHook({ players: [main, mini] });
  env.fireDoc('videodatachange');
  const pushes = songs(env);
  assert.ok(pushes.length >= 1, 'a song push must exist');
  assert.strictEqual(pushes[pushes.length - 1].videoId, 'mini-song', 'the visible player wins (baseline null)');
});

test('F3: two players with one readable API still yield an id', () => {
  const reader = {
    getVideoData: () => ({ video_id: 'only-reader', title: 'Reader' }),
    getClientRects: () => [{}],
  };
  const env = loadPageHook({ players: [{}, reader] });
  env.fireDoc('loadedmetadata');
  const pushes = songs(env);
  assert.strictEqual(pushes[pushes.length - 1].videoId, 'only-reader');
});

test('F6: three song signals in one navigation push one id', () => {
  let id = 'same-song';
  const env = loadPageHook({
    players: [{ getVideoData: () => ({ video_id: id, title: 'Same' }), getClientRects: () => [{}] }],
  });
  const install = songs(env).length;
  env.fireDoc('videodatachange');
  env.fireDoc('loadedmetadata');
  env.fireWin('yt-navigate-finish');
  const after = songs(env).length - install;
  assert.ok(after <= 1, 'one id per navigation (baseline 4 forced pushes)');
  id = 'next-song';
  env.fireDoc('videodatachange');
  assert.strictEqual(songs(env).length - install, after + 1, 'a genuine song change still forces a push');
});

function minimalActionsDom() {
  const listeners = new Map();
  const make = (tag) => ({
    tagName: String(tag).toUpperCase(),
    children: [],
    parentElement: null,
    attributes: new Map(),
    style: {},
    dataset: {},
    classList: { names: new Set(), add() {}, remove() {}, contains() { return false; }, toggle() { return false; } },
    listeners: new Map(),
    shadowRoot: null,
    isConnected: true,
    textContent: '',
    value: '',
    checked: false,
    hidden: false,
    type: '',
    isContentEditable: false,
    scrollHeight: 0,
    clientHeight: 0,
    currentTime: 0,
    duration: 300,
    paused: false,
    seeking: false,
    muted: true,
    volume: 50 * 0.00741,
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
    append(...nodes) { for (const n of nodes) this.appendChild(n); },
    remove() {},
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
    removeAttribute(k) { this.attributes.delete(k); },
    hasAttribute(k) { return this.attributes.has(k); },
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    attachShadow() { this.shadowRoot = make('#shadow-root'); return this.shadowRoot; },
    contains(node) { return node === this; },
    play() { return Promise.resolve(); },
  });
  const documentElement = make('html');
  const bar = make('ytmusic-player-bar');
  const panel = make('div');
  panel.setAttribute('id', 'main-panel');
  documentElement.appendChild(bar);
  documentElement.appendChild(panel);
  const doc = {
    documentElement,
    body: make('body'),
    visibilityState: 'visible',
    createElement: make,
    querySelector: (sel) => (sel === 'audio,video' ? doc.probe : null),
    probe: null,
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
  };
  const win = {
    document: doc,
    location: { href: 'https://music.youtube.com/watch?v=song-a' },
    innerHeight: 800,
    getComputedStyle: () => ({ overflowY: 'visible', visibility: 'visible', display: 'block' }),
    addEventListener() {},
    removeEventListener() {},
  };
  return { doc, win, make, documentElement };
}

function actionTimers() {
  const intervals = new Map();
  let id = 1;
  return {
    setTimeout(fn) { id++; return id; },
    clearTimeout() {},
    setInterval(fn, ms) { const key = id++; intervals.set(key, { fn, ms }); return key; },
    clearInterval(key) { intervals.delete(key); },
    tick() { for (const entry of [...intervals.values()]) entry.fn(); },
    delays() { return [...intervals.values()].map((e) => e.ms); },
  };
}

test('F5: the armed tick reuses its media binding and memoizes href parsing', async () => {
  const actions = require(path.join(PKG, 'player-actions.js'));
  const dom = minimalActionsDom();
  const timers = actionTimers();
  const media = dom.make('video');
  media.duration = 300;
  let providerCalls = 0;
  const controller = actions.createPlayerActions({
    window: dom.win,
    document: dom.doc,
    mediaProvider: () => {
      providerCalls++;
      return media;
    },
    pageHook: null,
    storage: {
      get: async () => ({
        playerActions: { sections: [{ videoId: 'song-a', startSeconds: 30, endSeconds: 60 }] },
      }),
      subscribe: () => () => {},
    },
    timers,
    now: () => 1000,
  });
  controller.setSongId('song-a', dom.win.location.href);
  await controller.start();
  await Promise.resolve();
  await Promise.resolve();
  const atStart = providerCalls;
  for (let i = 0; i < 10; i++) timers.tick();
  const duringTicks = providerCalls - atStart;
  console.log('     mediaProvider calls: ' + atStart + ' at start, ' + duringTicks + ' across 10 armed ticks');
  assert.ok(duringTicks <= 1, 'ten 100 ms ticks must not re-query the DOM (baseline 10)');

  const RealURL = global.URL;
  let constructed = 0;
  global.URL = class extends RealURL {
    constructor(...args) {
      super(...args);
      constructed++;
    }
  };
  try {
    assert.strictEqual(actions.songKeyFrom('https://music.youtube.com/watch?v=memo'), 'memo');
    assert.strictEqual(actions.songKeyFrom('https://music.youtube.com/watch?v=memo'), 'memo');
  } finally {
    global.URL = RealURL;
  }
  assert.strictEqual(constructed, 1, 'the same href must be parsed once (baseline 2)');
});

test('F8: the default provider finds an <audio> element', async () => {
  const actions = require(path.join(PKG, 'player-actions.js'));
  const dom = minimalActionsDom();
  const audio = dom.make('audio');
  audio.currentSrc = 'https://music.youtube.com/stream/audio-only';
  audio.duration = 300;
  dom.doc.probe = audio;
  const controller = actions.createPlayerActions({
    window: dom.win,
    document: dom.doc,
    pageHook: null,
    storage: { get: async () => ({}), subscribe: () => () => {} },
    timers: actionTimers(),
  });
  await controller.start();
  assert.ok(audio.listeners.get('timeupdate') && audio.listeners.get('timeupdate').length > 0,
    'an audio-only element must be bound (baseline: no listeners)');
});

test('F10: a wheel verdict is cached per composedPath signature', () => {
  const actions = require(path.join(PKG, 'player-actions.js'));
  const dom = minimalActionsDom();
  let styleCalls = 0;
  const getStyle = () => {
    styleCalls++;
    return { overflowY: 'visible', visibility: 'visible', display: 'block' };
  };
  const target = dom.make('button');
  const panel = dom.doc.documentElement.children.find((n) => n.getAttribute('id') === 'main-panel');
  target.parentElement = panel;
  const event = {
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    deltaY: 100,
    composedPath: () => [target, panel, dom.doc.documentElement, dom.doc, dom.win],
  };
  const first = actions.shouldHandleWheel(event, target, dom.doc, getStyle);
  assert.strictEqual(first.handle, true, 'precondition: the panel is a player surface');
  const afterFirst = styleCalls;
  const second = actions.shouldHandleWheel(event, target, dom.doc, getStyle);
  assert.strictEqual(second.handle, true);
  assert.strictEqual(styleCalls, afterFirst, 'a repeated composedPath must not re-read styles (baseline ' + afterFirst + ' reads)');
});

test('F7: rate corrections are coalesced into a ~50 ms window', () => {
  const src = read('content-script.js');
  assert.match(src, /RATE_CORRECTION_MS\s*=\s*50/, 'external ratechange must be debounced ~50 ms');
  assert.match(src, /controller\.rateTimer/, 'the debounce needs a per-controller timer');
});

test('F11: section sanitizing has one implementation shared with the SW', () => {
  const actions = require(path.join(PKG, 'player-actions.js'));
  assert.strictEqual(typeof actions.sanitizeTime, 'function');
  assert.strictEqual(typeof actions.sanitizeEntry, 'function');
  const forget = { videoId: 'x', startSeconds: null, endSeconds: null };
  assert.strictEqual(actions.sanitizeEntry(forget), null, 'the engine refuses a forget');
  assert.deepStrictEqual(actions.sanitizeEntry(forget, true), forget, 'the SW can accept one explicitly');
  const background = read('background.js');
  assert.doesNotMatch(background, /function normalizeSectionTime\(/);
  assert.doesNotMatch(background, /function normalizeSectionEntry\(/);
  assert.match(background, /sanitizeEntry\([^)]*true\)/);
});

test('F12: the injected panel uses inherited ui-kit tokens with fallbacks', () => {
  const src = read('player-actions.js');
  const panel = (src.match(/const PANEL_CSS = \[([\s\S]*?)\]\.join/) || [])[1] || '';
  assert.ok(panel.length > 1000, 'precondition: found PANEL_CSS');
  for (const token of ['--ink', '--line', '--radius-sm', '--radius-pill', '--card', '--muted', '--bad']) {
    assert.match(panel, new RegExp('var\\(' + token + ',[^)]+\\)'), token + ' must be inherited with a fallback');
  }
  assert.doesNotMatch(panel, /#33363d/);
  assert.doesNotMatch(panel, /border-radius:999px/);
  assert.doesNotMatch(panel, /border-radius:6px/);
});

test('F13: narration comments are gone from the hot action file', () => {
  const lines = read('player-actions.js').split(/\r?\n/);
  const comments = lines.filter((line) => /^\s*(\/\*|\*|\/\/)/.test(line));
  console.log('     player-actions comment lines: ' + comments.length);
  assert.ok(comments.length <= 70, 'comment debt must be cut (baseline 173)');
});

module.exports = {};
