'use strict';
// Popup meter surface: #meter-readout renders a stubbed status payload and
// falls back to an em dash without data. Silent: DOM and chrome stubs only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const POPUP_JS = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
const POPUP_HTML = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
const shared = require(path.join(ROOT, 'shared.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function el(id) {
  return {
    id, textContent: '', checked: false, disabled: false, value: '0',
    dataset: {}, addEventListener() {},
  };
}

function loadPopup(docPayload) {
  const elements = {};
  const get = (id) => (elements[id] ||= el(id));
  const sandbox = {
    document: { getElementById: get },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    Promise, JSON, Object, Array, String, Number, Boolean, Date, Math, Error, URL,
    chrome: {
      tabs: {
        query: async () => [{ id: 7, url: 'https://example.com/watch' }],
        sendMessage: async () => docPayload,
      },
      runtime: {
        sendMessage: async () => ({ ok: true, enabled: true, gainDb: 0, excluded: false, siteKey: 'example.com' }),
      },
      storage: { onChanged: { addListener() {} } },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.TabNormalizerShared = shared;
  vm.createContext(sandbox);
  vm.runInContext(POPUP_JS, sandbox, { filename: 'popup.js' });
  return get('meter-readout');
}

const DOC = {
  ok: true, siteKey: 'example.com', enabled: true, gainDb: 0,
  hookAlive: true, hookActive: true, processing: true, lastError: '',
};

test('popup: #meter-readout exists once and keeps the readout ids intact', () => {
  assert.equal((POPUP_HTML.match(/id="meter-readout"/g) || []).length, 1, 'one readout element');
  for (const id of ['hostname', 'status-pill', 'status-text', 'toggle', 'gain-slider', 'gain-value', 'reset-btn', 'exclude-btn']) {
    assert.equal((POPUP_HTML.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, '#' + id + ' survives');
  }
  assert.match(POPUP_HTML, /Audio Suite/, 'the popup carries the display name');
});

test('popup: the meter renders short-term LUFS, applied gain and true-peak', async () => {
  const readout = loadPopup({
    ...DOC,
    meter: {
      integratedLufs: -16.4, shortTermLufs: -14.2, momentaryLufs: -13.9,
      truePeakDb: -1.0, appliedGainDb: 3.5, normGainDb: 3.5, userTrimDb: 0,
      mode: 'normalize', warm: true, at: 1,
    },
  });
  await sleep(80);
  assert.equal(readout.textContent, '-14.2 LUFS · +3.5 dB · -1.0 TP');
});

test('popup: a meter without true-peak omits the true-peak field', async () => {
  const readout = loadPopup({
    ...DOC,
    meter: {
      integratedLufs: -16.4, shortTermLufs: -15.0, momentaryLufs: -14.0,
      truePeakDb: null, appliedGainDb: -2.5, normGainDb: -2.5, userTrimDb: 0,
      mode: 'normalize', warm: true, at: 1,
    },
  });
  await sleep(80);
  assert.equal(readout.textContent, '-15.0 LUFS · -2.5 dB');
});

test('popup: no meter payload shows the em-dash placeholder', async () => {
  const readout = loadPopup({ ...DOC, meter: null });
  await sleep(80);
  assert.equal(readout.textContent, '—');
});

test('popup: a meter with no finite loudness shows the placeholder', async () => {
  const readout = loadPopup({
    ...DOC,
    meter: {
      integratedLufs: null, shortTermLufs: null, momentaryLufs: null,
      truePeakDb: null, appliedGainDb: 0, normGainDb: 0, userTrimDb: 0,
      mode: 'normalize', warm: false, at: 1,
    },
  });
  await sleep(80);
  assert.equal(readout.textContent, '—');
});
