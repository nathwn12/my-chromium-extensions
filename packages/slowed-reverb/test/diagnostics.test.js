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

function createEnv(opts = {}) {
  const writes = [];
  const timers = new Map();
  let timerSeq = 1;
  const clock = Date.now();

  function FakeDate(...args) {
    return args.length ? new Date(...args) : new Date(clock);
  }
  FakeDate.now = () => clock;

  const storage = {
    local: {
      async get(key) {
        if (key && typeof key === 'object') {
          const result = { ...key };
          if (Object.prototype.hasOwnProperty.call(key, 'debugLog')) result.debugLog = opts.storedLog || [];
          if (Object.prototype.hasOwnProperty.call(key, 'debugMode')) result.debugMode = Boolean(opts.debugMode);
          return result;
        }
        if (key === 'debugMode') return { debugMode: Boolean(opts.debugMode) };
        if (key === 'debugLog') return { debugLog: opts.storedLog || [] };
        return {};
      },
      async set(items) {
        writes.push(items);
      },
    },
    onChanged: { addListener() {}, removeListener() {} },
  };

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
    Event,
    EventTarget,
    queueMicrotask,
    setTimeout(fn, ms) {
      const id = timerSeq++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval() {
      return timerSeq++;
    },
    clearInterval() {},
  };

  class StubMedia extends EventTarget {
    constructor() {
      super();
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.preservesPitch = true;
      this.mozPreservesPitch = true;
      this.webkitPreservesPitch = true;
      this.muted = false;
      this.volume = 1;
      this.paused = false;
      this.ended = false;
      this.readyState = 4;
      this.currentSrc = 'https://music.youtube.com/stream';
      this.isConnected = true;
    }
    captureStream() {
      const track = { kind: 'audio', stop() {} };
      return { getAudioTracks: () => [track], getTracks: () => [track], addEventListener() {} };
    }
    pause() {
      this.paused = true;
    }
  }
  StubMedia.HAVE_CURRENT_DATA = 2;

  class StubAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createGain() {
      const gain = {
        value: 0,
        setTargetAtTime(value) { gain.value = value; },
        setValueAtTime(value) { gain.value = value; },
        cancelScheduledValues() {},
      };
      return { gain, connect() {}, disconnect() {} };
    }
    async resume() { this.state = 'running'; }
    async suspend() { this.state = 'suspended'; }
    async close() { this.state = 'closed'; }
  }
  class StubWorkletNode {
    constructor() {
      this.port = { postMessage() {} };
    }
    connect() {}
    disconnect() {}
  }

  const runtimeHandlers = [];
  const docListeners = {};
  const winListeners = {};
  const mediaElements = [];
  sandbox.location = { origin: 'https://music.youtube.com', href: 'https://music.youtube.com/' };
  sandbox.chrome = {
    runtime: {
      id: 'test-extension',
      getURL: (file) => file,
      onMessage: {
        addListener(fn) { runtimeHandlers.push(fn); },
        removeListener(fn) {
          const index = runtimeHandlers.indexOf(fn);
          if (index >= 0) runtimeHandlers.splice(index, 1);
        },
      },
      async sendMessage(message) {
        if (message && message.type === 'GET_TAB_RUNTIME_STATE') {
          return { eligible: true, bypass: false, settings: { slow: 0.8, reverbIntensity: 0.5 } };
        }
        return { ok: true };
      },
    },
    storage,
  };
  sandbox.document = {
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    querySelectorAll: () => mediaElements.filter((media) => media.isConnected),
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
  };
  sandbox.window = {
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener() {},
    postMessage() {},
  };
  sandbox.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  sandbox.HTMLMediaElement = StubMedia;
  sandbox.AudioContext = StubAudioContext;
  sandbox.AudioWorkletNode = StubWorkletNode;

  vm.createContext(sandbox);
  for (const file of ['shared.js', 'content-script.js']) {
    vm.runInContext(read(file), sandbox, { filename: file });
  }

  const env = {
    sandbox,
    writes,
    api: sandbox.__slowedReverbAudioContent,
    addMedia() {
      const media = new StubMedia();
      mediaElements.push(media);
      return media;
    },
    fireDoc(type, target) {
      for (const fn of docListeners[type] || []) fn({ target });
    },
    sendRuntime(message) {
      for (const fn of runtimeHandlers) fn(message, {}, () => {});
    },
    runTimer(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    async settle(rounds = 8) {
      for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((resolve) => realSetTimeout(resolve, 0));
      }
    },
  };
  return env;
}

function debugWrites(env) {
  return env.writes.filter((item) => Object.prototype.hasOwnProperty.call(item, 'debugLog'));
}

test('off: no log entries and no debugLog storage write', async () => {
  const env = createEnv({ debugMode: false });
  const media = env.addMedia();
  env.fireDoc('play', media);
  for (let i = 0; i < 12; i++) await env.settle(2);
  env.sendRuntime({ type: 'APPLY_LIVE_SETTINGS', settings: { slow: 0.6, reverbIntensity: 0.5 } });
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.6, reverbIntensity: 0.5 } });
  for (let i = 0; i < 10; i++) await env.settle(2);
  env.runTimer(250);

  assert.deepEqual(env.api.__testDebugEntries(), [], 'off must record nothing');
  assert.equal(debugWrites(env).length, 0, 'off must write nothing');
});

test('on: attach, rate.change and teardown are recorded with short details', async () => {
  const env = createEnv({ debugMode: true });
  const media = env.addMedia();
  env.fireDoc('play', media);
  for (let i = 0; i < 40 && !env.api.__testDebugEntries().some((entry) => entry.event === 'attach'); i++) {
    await env.settle(2);
  }
  env.sendRuntime({ type: 'APPLY_LIVE_SETTINGS', settings: { slow: 0.6, reverbIntensity: 0.5 } });
  await env.settle(4);
  env.sendRuntime({ type: 'APPLY_TAB_STATE', bypass: true, settings: { slow: 0.6, reverbIntensity: 0.5 } });
  for (let i = 0; i < 8; i++) await env.settle(2);

  const entries = env.api.__testDebugEntries();
  const names = entries.map((entry) => entry.event);
  assert.ok(names.includes('attach'), 'attach is recorded');
  assert.ok(names.includes('rate.change'), 'rate.change is recorded');
  assert.ok(names.includes('teardown'), 'teardown is recorded');
  assert.deepEqual(Object.keys(entries[0]).sort(), ['detail', 'event', 'src', 'ts'], 'entry shape');
  const teardown = entries.find((entry) => entry.event === 'teardown');
  assert.match(teardown.detail, /bypass/, 'teardown carries a reason');
  assert.ok(teardown.detail.length <= 60, 'detail stays short');
  env.runTimer(250);
  assert.equal(debugWrites(env).length, 1, 'one debounced storage write');
});

test('on: the in-memory ring and the stored log cap at 500 entries', async () => {
  const env = createEnv({ debugMode: true });
  await env.settle(4);
  for (let i = 0; i <= 500; i++) env.api.__testDebugRecord('e' + i, 'd');

  const entries = env.api.__testDebugEntries();
  assert.equal(entries.length, 500, 'the ring holds 500 entries');
  assert.equal(entries[0].event, 'e1', 'the oldest entry is dropped');
  assert.equal(entries.at(-1).event, 'e500', 'the newest entry is kept');
  env.runTimer(250);
  assert.equal(debugWrites(env)[0].debugLog.length, 500, 'storage holds 500 entries');
});

function createSettingsEnv(entries, initialMode = false) {
  const clipboard = { text: null };
  const writes = [];
  const elements = {};
  let mode = initialMode;
  for (const id of ['debug-toggle', 'debug-copy', 'debug-log', 'debug-status']) {
    elements[id] = {
      value: '',
      textContent: '',
      checked: false,
      dataset: {},
      listeners: {},
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      focus() {},
      select() {},
      fire(type) { for (const fn of this.listeners[type] || []) fn(); },
    };
  }
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Promise,
    Array,
    Number,
    String,
    Boolean,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    document: {
      getElementById: (id) => elements[id] || null,
      execCommand: () => true,
    },
    navigator: { clipboard: { writeText: async (text) => { clipboard.text = text; } } },
    chrome: {
      storage: {
        local: {
          get: async (keys) => ({ ...keys, debugMode: mode, debugLog: entries }),
          set: async (items) => {
            writes.push(items);
            if (Object.prototype.hasOwnProperty.call(items, 'debugMode')) mode = Boolean(items.debugMode);
          },
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('options.js'), sandbox, { filename: 'options.js' });
  return { sandbox, elements, clipboard, writes };
}

async function settleEnv() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => realSetTimeout(resolve, 0));
}

test('settings: a dedicated options page ships and debug mode starts off', async () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.deepEqual(manifest.options_ui, { page: 'options.html', open_in_tab: true });
  const settings = createSettingsEnv([]);
  await settleEnv();
  assert.equal(settings.elements['debug-toggle'].checked, false, 'off by default');

  settings.elements['debug-toggle'].checked = true;
  settings.elements['debug-toggle'].fire('change');
  await settleEnv();
  assert.deepEqual(settings.writes, [{ debugMode: true }], 'the toggle writes only the flag');
  assert.equal(settings.elements['debug-toggle'].checked, true, 'the toggle state follows the write');
});

test('settings: Copy log copies the last lines in order', async () => {
  const entries = [
    { ts: 1000, src: 'cs', event: 'first', detail: 'a' },
    { ts: 2000, src: 'cs', event: 'second', detail: 'b' },
  ];
  const settings = createSettingsEnv(entries);
  await settleEnv();

  const lines = settings.sandbox.SlowedReverbDebugUi.formatDebugLines(entries);
  assert.equal(lines.length, 2, 'both entries become lines');
  assert.ok(lines[0].includes('first'), 'the older line comes first');
  assert.ok(lines[1].includes('second'), 'the newer line comes second');
  assert.equal(lines[0].split(' ')[0], new Date(1000).toISOString(), 'the line starts with the timestamp');
  assert.equal(settings.elements['debug-log'].value, lines.join('\n'), 'the textarea shows the ordered lines');

  settings.elements['debug-copy'].fire('click');
  await settleEnv();
  assert.equal(settings.clipboard.text, lines.join('\n'), 'Copy log copies the ordered lines');
});

test('popup: a cogwheel Settings button and no debug controls', () => {
  const html = read('popup.html');
  const js = read('popup.js');
  const header = (html.match(/<header>[\s\S]*?<\/header>/) || [])[0] || '';
  assert.equal((header.match(/<header>\s*<([a-z]+)/i) || [])[1] || '', 'button', 'the cogwheel is the first header element');
  assert.match(header, /class="settings-cog"/, 'the cog uses the kit class');
  assert.doesNotMatch(html, /<style>/, 'the popup keeps its styling in the kit and its stylesheet');
  const button = (html.match(/<button[^>]*id="settings-btn"[\s\S]*?<\/button>/) || [])[0] || '';
  assert.ok(button, 'the header has a settings button');
  assert.match(button, /aria-label="Settings"/, 'the button has an accessible name');
  assert.match(button, /title="Settings"/, 'the button has a title');
  assert.match(button, /<svg[\s\S]*?<\/svg>/, 'the button contains an inline icon');
  const kit = read('ui-kit/components.css');
  assert.match(kit, /\.settings-cog svg\s*\{[^}]*stroke:\s*currentColor/, 'the kit icon inherits the text colour');
  assert.match(js, /openOptionsPage/, 'the button opens the settings page');
  for (const id of ['debug-toggle', 'debug-copy', 'debug-log', 'debug-status']) {
    assert.equal(html.includes(id), false, id + ' is absent from popup markup');
    assert.equal(js.includes(id), false, id + ' is absent from popup script');
  }
  assert.equal(js.includes('formatDebugLines'), false, 'no log formatter in the popup');
  assert.equal(js.includes('DEBUG_KEY'), false, 'no debug flag in the popup');
});

test('popup: console header, labelled sliders and kit button classes', () => {
  const html = read('popup.html');
  const header = (html.match(/<header>[\s\S]*?<\/header>/) || [])[0] || '';
  assert.match(header, /id="settings-btn" class="settings-cog"/, 'the cog uses the kit class');
  assert.match(header, /class="mark"/, 'the header has a mark tile');
  assert.match(header, /class="name"/, 'the name uses the kit class');
  assert.match(header, /class="pill"/, 'the status pill uses the kit class');
  assert.match(html, /for="slow-slider">Playback rate</, 'the rate slider is labelled');
  assert.match(html, /for="intensity-slider">Reverb volume</, 'the percentage slider reads as volume');
  assert.match(html, /class="btn" id="reset-btn"/, 'Reset uses the kit button class');
  assert.doesNotMatch(html, /class="icon-btn"/, 'the old icon button class is gone');
});

test('settings: the page links the vendored kit and uses the console shell', () => {
  const html = read('options.html');
  const links = [...html.matchAll(/<link\b[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  const tokens = links.indexOf('ui-kit/tokens.css');
  const components = links.indexOf('ui-kit/components.css');
  assert.ok(tokens >= 0 && components >= 0, 'both kit sheets are linked');
  assert.ok(tokens < components, 'tokens load before components');
  assert.match(html, /<main class="popup settings">/, 'the kit centres the shell at 560px');
  assert.match(html, /class="back"/, 'the header has a back arrow');
  assert.match(html, /class="settings-title">Settings/, 'the header has the Settings title');
  assert.doesNotMatch(html, /<style>/, 'the page has no inline stylesheet');
  assert.ok(html.indexOf('About') < html.indexOf('Diagnostics'), 'About comes first');
  assert.match(html, /Slowed Reverb changes playback speed and reverb locally\./, 'the About line is exact');
  assert.ok(html.indexOf('"debug-toggle"') < html.indexOf('"debug-copy"'), 'the toggle precedes Copy log');
  assert.match(html, /id="debug-log"[^>]*aria-label="Debug log"/, 'the log view keeps its name');
});

test('signature: one accent token in lava pink', () => {
  const css = read('popup.css');
  const accents = css.match(/--accent\s*:/g) || [];
  assert.equal(accents.length, 1, 'one accent declaration');
  assert.match(css, /--accent:\s*light-dark\([^,]+,\s*#FF7A9C\)/, 'the dark accent is lava pink');
  assert.doesNotMatch(css, /#3FD69B|#2FAF7B/i, 'the green accent is gone');
  assert.match(read('popup.html'), /href="popup\.css"/, 'the popup loads its own accent sheet');
  assert.match(fs.readFileSync(path.join(PKG, 'assets', 'icon.svg'), 'utf8'), /stroke="#FF7A9C"/, 'the icon uses the product accent');
});

test('icons exist at every manifest size', () => {
  for (const size of [16, 24, 32, 48, 128]) {
    const png = fs.readFileSync(path.join(PKG, 'icons', 'icon' + size + '.png'));
    assert.equal(png.readUInt32BE(16), size, 'icon' + size + ' width');
    assert.equal(png.readUInt32BE(20), size, 'icon' + size + ' height');
  }
});

test('popup mark carries the decaying waveform glyph', () => {
  const html = read('popup.html');
  const mark = (html.match(/<span class="mark"[\s\S]*?<\/span>/) || [])[0];
  assert.ok(mark, 'the header has a mark tile');
  assert.match(mark, /viewBox="0 0 20 20"/);
  assert.match(mark, /M3 10 C4 3 6 17 8 10 C9\.5 4\.5 11\.5 14\.5 13\.5 10/);
  assert.doesNotMatch(mark, /M5 6v12/, 'the old descending bars are gone');
  assert.doesNotMatch(html, /<img/, 'the mark is inline SVG');
});
