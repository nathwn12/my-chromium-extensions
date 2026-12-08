'use strict';

/* global require, __dirname, setImmediate */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const box = { console };
vm.createContext(box);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8'), box, { filename: 'shared.js' });
const { resolveStatus } = box.SlowedReverbShared;

const live = (extra) => ({
  ok: true,
  eligible: true,
  bypass: false,
  attachedCount: 0,
  totalCount: 0,
  ...extra,
});


const src = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const IDS = [
  'page-title', 'reset-btn', 'status-pill', 'status-text', 'power-toggle',
  'slow-slider', 'slow-readout', 'intensity-slider', 'intensity-readout',
];

function createPopup({ cached = null } = {}) {
  const els = {};
  for (const id of IDS) {
    els[id] = {
      value: '', checked: false, textContent: '', disabled: false, dataset: {}, attrs: {},
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
      addEventListener() {},
    };
  }
  const paints = [];
  els['status-pill'].dataset = new Proxy({}, {
    set(target, key, value) {
      if (key === 'state') paints.push(String(value));
      Reflect.set(target, key, value);
      return true;
    },
  });
  const box = {
    console, URL,
    document: { getElementById: (id) => els[id] || null },
    setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout,
    chrome: {
      tabs: {
        query: async () => [{ id: 1, url: 'https://music.youtube.com/watch?v=a' }],
        sendMessage: async () => ({ ok: true, eligible: true, bypass: false, attachedCount: 1 }),
      },
      runtime: {
        sendMessage: async (message) => message.type === 'GET_POPUP_STATE'
          ? { ok: true, eligible: true, bypass: false, siteKey: 'music.youtube.com', settings: { slow: 1, reverbIntensity: 0 } }
          : { ok: true },
      },
      storage: { local: {
        get: async (key) => key === 'popupStatus' ? (cached ? { popupStatus: cached } : {}) : { siteToggles: {} },
        set: async () => {},
      } },
    },
  };
  vm.createContext(box);
  vm.runInContext(src('shared.js'), box, { filename: 'shared.js' });
  vm.runInContext(src('popup.js'), box, { filename: 'popup.js' });
  return { els, paints };
}

const settle = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('active attached state resolves to active', () => {
  const view = resolveStatus(live({ attachedCount: 1, totalCount: 1 }), { slow: 1.05, reverbIntensity: 0.4 });
  assert.equal(view.state, 'active');
  assert.equal(view.tone, 'connected');
  assert.equal(view.label, 'Active');
});

test('neutral 1x eligible state resolves to active, never waiting', () => {
  const view = resolveStatus(live({ attachedCount: 0, totalCount: 0 }), { slow: 1, reverbIntensity: 0 });
  assert.equal(view.state, 'active');
  assert.equal(view.label, 'Active');
  assert.ok(!/^waiting$/i.test(view.label));
});

test('no media eligible state resolves to waiting with a reason', () => {
  const view = resolveStatus(live({ attachedCount: 0, totalCount: 0 }), { slow: 1.1, reverbIntensity: 0.5 });
  assert.equal(view.state, 'waiting');
  assert.equal(view.tone, 'waiting');
  assert.match(view.label, /waiting for media/i);
  assert.ok(view.reason && view.reason.length > 0);
  assert.notEqual(view.label, 'Waiting');
});

test('pending attach resolves to starting', () => {
  const view = resolveStatus(live({ attachedCount: 0, totalCount: 1 }), { slow: 1.1, reverbIntensity: 0.5 });
  assert.equal(view.state, 'starting');
  assert.equal(view.tone, 'starting');
  assert.match(view.label, /connecting|starting/i);
});

test('error resolves to error with a short reason', () => {
  const view = resolveStatus(live({ error: 'attach failed' }), { slow: 1.1, reverbIntensity: 0.5 });
  assert.equal(view.state, 'error');
  assert.equal(view.tone, 'error');
  assert.equal(view.label, 'Error');
  assert.match(view.reason, /attach failed/i);
});

test('bypass resolves to off', () => {
  const view = resolveStatus(live({ bypass: true, attachedCount: 1 }), { slow: 1.1, reverbIntensity: 0.5 });
  assert.equal(view.state, 'off');
  assert.equal(view.tone, 'off');
  assert.match(view.label, /off|disabled|unsupported/i);
});

test('cached active status paints active first, never starting', async () => {
  const popup = createPopup({ cached: { state: 'active', tone: 'connected', label: 'Active', reason: 'Active' } });
  await settle();
  assert.equal(popup.paints[0], 'active', JSON.stringify(popup.paints));
  assert.equal(popup.els['status-pill'].dataset.state, 'active');
  assert.doesNotMatch(src('popup.html'), /data-state="starting"|>\s*Starting\s*</);
});

test('no cached status allows a starting paint before the live reply', async () => {
  const popup = createPopup();
  await settle();
  assert.equal(popup.paints[0], 'starting', JSON.stringify(popup.paints));
  assert.equal(popup.els['status-pill'].dataset.state, 'active');
});
