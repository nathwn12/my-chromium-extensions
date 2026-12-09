'use strict';

/* global require, __dirname, process, setImmediate */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const src = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const IDS = [
  'page-title', 'reset-btn', 'status-pill', 'status-text', 'power-toggle',
  'slow-slider', 'slow-readout', 'intensity-slider', 'intensity-readout',
  'export-btn', 'import-btn', 'import-file', 'settings-btn',
];

function createPopup(opts = {}) {
  const els = {};
  for (const id of IDS) {
    els[id] = {
      value: '',
      checked: false,
      textContent: '',
      disabled: false,
      dataset: {},
      attrs: {},
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      _handlers: {},
      addEventListener(type, fn) {
        (this._handlers[type] = this._handlers[type] || []).push(fn);
      },
      fire(type) {
        for (const fn of this._handlers[type] || []) fn({});
      },
    };
  }

  let now = 9000;
  const persistCalls = [];
  const bypassCalls = [];
  const sentMessages = [];
  const timers = [];
  const box = {
    console,
    URL,
    document: { getElementById: (id) => els[id] || null },
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    Date: { now: () => now },
    chrome: {
      tabs: {
        query: async () => [{ id: 1, url: 'https://music.youtube.com/watch?v=abc' }],
        sendMessage: async (_id, message) => {
          if (message.type === 'GET_LIVE_STATUS') {
            const live = opts.onLiveStatus ? opts.onLiveStatus() : { ok: true, eligible: true, bypass: false, attachedCount: 1 };
            return live;
          }
          if (message.type === 'APPLY_LIVE_SETTINGS') {
            if (opts.rejectLivePush) throw new Error('no receiver');
            return { ok: true };
          }
          return { ok: true };
        },
      },
      runtime: {
        sendMessage: async (message) => {
          sentMessages.push(message);
          if (message.type === 'GET_POPUP_STATE') {
            if (opts.popupStateReplies && opts.popupStateReplies.length) return opts.popupStateReplies.shift();
            return { ok: true, eligible: true, bypass: false,
              settings: opts.stateSettings || { slow: 1, reverbIntensity: 0, volume: null }, siteKey: 'music.youtube.com' };
          }
          if (message.type === 'SET_SITE_SETTINGS') {
            persistCalls.push(message);
            return opts.onPersist ? opts.onPersist(message) : { ok: true };
          }
          if (message.type === 'SET_TAB_BYPASS') {
            bypassCalls.push(message);
            if (opts.onBypass) return opts.onBypass(message);
            if (opts.bypassReplies && opts.bypassReplies.length) return opts.bypassReplies.shift();
            return { ok: true, eligible: true, bypass: Boolean(message.bypass),
              settings: opts.stateSettings || { slow: 1, reverbIntensity: 0, volume: null }, siteKey: 'music.youtube.com' };
          }
          return { ok: true };
        },
      },
      storage: {
        local: {
          get: async () => ({ siteToggles: {} }),
          set: async () => {},
        },
      },
    },
  };
  vm.createContext(box);
  vm.runInContext(src('shared.js'), box, { filename: 'shared.js' });
  vm.runInContext(src('popup.js'), box, { filename: 'popup.js' });
  return {
    els,
    persistCalls,
    bypassCalls,
    sentMessages,
    timers,
    fireInterval: () => { for (const timer of timers) timer.fn(); },
    setNow: (value) => { now = value; },
  };
}

const settle = async () => {
  for (let i = 0; i < 15; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function withRejections(run) {
  const rejections = [];
  const handler = (error) => rejections.push(String(error && error.message ? error.message : error));
  process.on('unhandledRejection', handler);
  try {
    return { value: await run(), rejections };
  } finally {
    process.off('unhandledRejection', handler);
  }
}

function changeSlow(popup, value, now) {
  popup.setNow(now);
  popup.els['slow-slider'].value = String(value);
  popup.els['slow-slider'].fire('change');
}

test('slider aria-valuetext speaks the units shown in each readout', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup();
    await settle();
    assert.equal(p.els['slow-slider'].getAttribute('aria-valuetext'), '1.00x');
    assert.equal(p.els['intensity-slider'].getAttribute('aria-valuetext'), '0 percent');

    p.setNow(9500);
    p.els['slow-slider'].value = '1.25';
    p.els['slow-slider'].fire('input');
    assert.equal(p.els['slow-readout'].textContent, '1.25x');
    assert.equal(p.els['slow-slider'].getAttribute('aria-valuetext'), '1.25x');

    p.els['intensity-slider'].value = '0.4';
    p.els['intensity-slider'].fire('input');
    assert.equal(p.els['intensity-readout'].textContent, '40%');
    assert.equal(p.els['intensity-slider'].getAttribute('aria-valuetext'), '40 percent');

    p.els['reset-btn'].fire('click');
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.els['slow-slider'].getAttribute('aria-valuetext'), '1.00x');
  assert.equal(popup.els['intensity-slider'].getAttribute('aria-valuetext'), '0 percent');
});

test('reset restores only speed and reverb, keeping wheel volume and lock pitch', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({ stateSettings: { slow: 0.8, reverbIntensity: 0.6, volume: 65, lockPitch: true } });
    await settle();
    p.els['reset-btn'].fire('click');
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.persistCalls.length, 1);
  assert.equal(popup.persistCalls[0].settings.slow, 1);
  assert.equal(popup.persistCalls[0].settings.reverbIntensity, 0);
  assert.equal(popup.persistCalls[0].settings.volume, 65, 'wheel volume survives reset');
  assert.equal(popup.persistCalls[0].settings.lockPitch, true, 'lock pitch survives reset');
  assert.equal('persist' in popup.persistCalls[0], false, 'the dead persist flag is not sent');
});

test('save rejection reports an error receipt and no unhandled rejection', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({ onPersist: async () => { throw new Error('storage rejected'); } });
    await settle();
    changeSlow(p, 1.25, 9500);
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].textContent, 'Error');
  assert.equal(popup.els['status-pill'].dataset.tone, 'error');
  assert.match(popup.els['status-text'].textContent, /save/i);
  assert.equal(popup.els['slow-readout'].textContent, '1.25x');
});

test('unsuccessful save reply reports an error receipt', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({ onPersist: async () => ({ ok: false }) });
    await settle();
    changeSlow(p, 1.15, 9500);
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].dataset.tone, 'error');
  assert.match(popup.els['status-text'].textContent, /save/i);
});

test('late rejection from an older save does not clobber a newer success', async () => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      onPersist: async () => {
        calls += 1;
        if (calls === 1) {
          await gate;
          throw new Error('storage rejected');
        }
        return { ok: true };
      },
    });
    await settle();
    changeSlow(p, 1.10, 9500);
    await settle();
    changeSlow(p, 1.20, 9600);
    await settle();
    releaseFirst();
    await settle();
    return p;
  });

  assert.equal(calls, 2);
  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].dataset.tone, 'connected');
  assert.equal(popup.els['status-text'].textContent, 'Active');
});

test('live push failure stays a push failure, not a save receipt', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({ rejectLivePush: true });
    await settle();
    changeSlow(p, 1.05, 9500);
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].dataset.tone, 'connected');
  assert.equal(popup.els['status-text'].textContent, 'Active');
  assert.equal(popup.persistCalls.length, 1);
});

test('recurring refresh keeps the failed save receipt visible', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({ onPersist: async () => { throw new Error('storage rejected'); } });
    await settle();
    changeSlow(p, 1.25, 9500);
    await settle();
    p.fireInterval();
    await settle();
    p.fireInterval();
    await settle();
    return p;
  });

  assert.equal(popup.timers.length, 1, 'the 1 s refresh is captured, not disabled');
  assert.equal(popup.timers[0].ms, 1000);
  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].textContent, 'Error');
  assert.equal(popup.els['status-pill'].dataset.tone, 'error');
  assert.equal(popup.els['status-text'].textContent, 'Could not save settings');
});

test('late success of an older save does not erase a newer failed save', async () => {
  let releaseOld;
  const gate = new Promise((resolve) => { releaseOld = resolve; });
  let calls = 0;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      onPersist: async () => {
        calls += 1;
        if (calls === 1) {
          await gate;
          return { ok: true };
        }
        throw new Error('storage rejected');
      },
    });
    await settle();
    changeSlow(p, 1.10, 9500);
    await settle();
    changeSlow(p, 1.20, 9600);
    await settle();
    releaseOld();
    await settle();
    return p;
  });

  assert.equal(calls, 2);
  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].dataset.tone, 'error');
  assert.equal(popup.els['status-text'].textContent, 'Could not save settings');
});

test('in-flight poll refresh resolving after a failed save does not erase the error', async () => {
  let releaseLive;
  const gate = new Promise((resolve) => { releaseLive = resolve; });
  let liveCalls = 0;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      onLiveStatus: async () => {
        liveCalls += 1;
        if (liveCalls === 2) await gate;
        return { ok: true, eligible: true, bypass: false, attachedCount: 1 };
      },
      onPersist: async () => { throw new Error('storage rejected'); },
    });
    await settle();
    p.fireInterval();
    await settle();
    changeSlow(p, 1.25, 9500);
    await settle();
    releaseLive();
    await settle();
    return p;
  });

  assert.ok(liveCalls >= 2, 'a poll refresh was in flight');
  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].dataset.tone, 'error');
  assert.equal(popup.els['status-text'].textContent, 'Could not save settings');
});

test('newer successful save clears the failed save receipt', async () => {
  let calls = 0;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      onPersist: async () => {
        calls += 1;
        return calls === 1 ? { ok: false } : { ok: true };
      },
    });
    await settle();
    changeSlow(p, 1.10, 9500);
    await settle();
    changeSlow(p, 1.20, 9600);
    await settle();
    return p;
  });

  assert.equal(calls, 2);
  assert.deepEqual(rejections, []);
  assert.equal(popup.els['status-pill'].dataset.tone, 'connected');
  assert.equal(popup.els['status-text'].textContent, 'Active');
});

test('power toggle clears the failed save receipt', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({ onPersist: async () => { throw new Error('storage rejected'); } });
    await settle();
    changeSlow(p, 1.25, 9500);
    await settle();
    p.setNow(9600);
    p.els['power-toggle'].checked = false;
    p.els['power-toggle'].fire('change');
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.notEqual(popup.els['status-pill'].dataset.tone, 'error');
});

test('import refuses a file over 2 MiB by size before reading it', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup();
    await settle();
    let textCalls = 0;
    p.els['import-file'].files = [{
      size: 2 * 1024 * 1024 + 1,
      text: async () => {
        textCalls += 1;
        return JSON.stringify({ sections: [{ videoId: 'x', startSeconds: 1, endSeconds: 2 }] });
      },
    }];
    p.els['import-file'].fire('change');
    await settle();
    assert.equal(textCalls, 0, 'oversized file is refused before file.text() runs');
    assert.equal(p.sentMessages.some((message) => message.type === 'IMPORT_PLAYER_SECTIONS'), false, 'oversized file sends no import message');
    assert.equal(p.els['status-text'].textContent, 'Could not import sections', 'refusal shows the import error message');
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.ok(popup);
});
test('import refuses a file whose size is not a finite number before reading it', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup();
    await settle();
    for (const badSize of [Number.NaN, undefined]) {
      let textCalls = 0;
      p.els['import-file'].files = [{
        size: badSize,
        text: async () => {
          textCalls += 1;
          return JSON.stringify({ sections: [{ videoId: 'x', startSeconds: 1, endSeconds: 2 }] });
        },
      }];
      p.els['import-file'].fire('change');
      await settle();
      assert.equal(textCalls, 0, 'size ' + String(badSize) + ' is refused before file.text() runs');
      assert.equal(p.sentMessages.some((message) => message.type === 'IMPORT_PLAYER_SECTIONS'), false, 'unbounded file sends no import message');
      assert.equal(p.els['status-text'].textContent, 'Could not import sections', 'refusal shows the import error message');
    }
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.ok(popup);
});

test('MAJOR2 (popup retry): a stale popup state is retried once and never renders the stale payload', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      popupStateReplies: [
        { ok: false, error: 'stale', queued: true },
        { ok: true, eligible: true, bypass: false, settings: { slow: 0.77, reverbIntensity: 0.4, volume: null }, siteKey: 'music.youtube.com' },
      ],
    });
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.sentMessages.filter((message) => message.type === 'GET_POPUP_STATE').length, 2, 'popup retries GET_POPUP_STATE exactly once on stale');
  assert.equal(popup.els['slow-slider'].value, '0.77', 'popup renders the retried newest payload, never the stale-mixed one');
  assert.equal(popup.els['slow-readout'].textContent, '0.77x');
});

test('MAJOR2 (popup write epoch): a superseded toggle never re-sends or applies its stale retry', async () => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let persistedBypass = false;
  let calls = 0;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      onBypass: async (message) => {
        calls += 1;
        persistedBypass = Boolean(message.bypass);
        if (calls === 1) {
          await gate;
          return { ok: false, error: 'stale', queued: true };
        }
        return { ok: true, eligible: true, bypass: Boolean(message.bypass),
          settings: { slow: 1, reverbIntensity: 0, volume: null }, siteKey: 'music.youtube.com' };
      },
    });
    await settle();
    p.els['power-toggle'].checked = false;
    p.els['power-toggle'].fire('change');
    await settle();
    p.els['power-toggle'].checked = true;
    p.els['power-toggle'].fire('change');
    await settle();
    releaseFirst();
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.bypassCalls.length, 2, 'the superseded first toggle never re-sends its bypass write');
  assert.deepEqual(popup.bypassCalls.map((message) => message.bypass), [true, false], 'only toggle A then toggle B were written');
  assert.equal(persistedBypass, false, 'final persisted bypass agrees with toggle B');
  assert.equal(popup.els['power-toggle'].checked, true, 'checkbox agrees with toggle B (power on)');
});

test('HOLD MAJOR2: a stale retry never re-sends a superseded bypass write after a newer toggle', async () => {
  let persistedBypass = false;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  let calls = 0;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      onBypass: async (message) => {
        calls += 1;
        if (calls === 1) return { ok: false, error: 'stale', queued: true };
        if (calls === 2) await retryGate;
        persistedBypass = Boolean(message.bypass);
        return { ok: true, eligible: true, bypass: Boolean(message.bypass),
          settings: { slow: 1, reverbIntensity: 0, volume: null }, siteKey: 'music.youtube.com' };
      },
    });
    await settle();
    p.els['power-toggle'].checked = false;
    p.els['power-toggle'].fire('change');
    await settle();
    p.els['power-toggle'].checked = true;
    p.els['power-toggle'].fire('change');
    await settle();
    releaseRetry();
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.bypassCalls.length, 2, 'only the two user toggles write bypass; no stale retry re-send');
  assert.deepEqual(popup.bypassCalls.map((message) => message.bypass), [true, false], 'the superseded first toggle never re-sends');
  assert.equal(persistedBypass, false, 'the newer second toggle wins in storage');
  assert.equal(popup.els['power-toggle'].checked, true, 'the checkbox agrees with the newer toggle');
});
test('MINOR2 (popup stale convergence): two stale replies converge the checkbox to the persisted bypass', async () => {
  let persistedBypass = false;
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      popupStateReplies: [
        { ok: true, eligible: true, bypass: false, settings: { slow: 1, reverbIntensity: 0, volume: null }, siteKey: 'music.youtube.com' },
        { ok: true, eligible: true, bypass: true, settings: { slow: 1, reverbIntensity: 0, volume: null }, siteKey: 'music.youtube.com' },
      ],
      onBypass: async (message) => {
        persistedBypass = Boolean(message.bypass);
        return { ok: false, error: 'stale', queued: true };
      },
    });
    await settle();
    p.els['power-toggle'].checked = false;
    p.els['power-toggle'].fire('change');
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(persistedBypass, true, 'precondition: background persisted the new bypass');
  assert.equal(popup.bypassCalls.length, 1, 'the bypass write is sent once; a stale reply never re-sends it');
  assert.equal(popup.sentMessages.filter((message) => message.type === 'GET_POPUP_STATE').length, 2, 'popup requests a fresh state after stale exhaustion');
  assert.equal(popup.els['power-toggle'].checked, false, 'checkbox renders the persisted bypass (power off), never the pre-write value');
});

test('MINOR3 (popup init delayed retry): stale, stale, then converged state renders supported', async () => {
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      popupStateReplies: [
        { ok: false, error: 'stale', queued: true },
        { ok: false, error: 'stale', queued: true },
        { ok: true, eligible: true, bypass: false, settings: { slow: 0.66, reverbIntensity: 0.4, volume: null }, siteKey: 'music.youtube.com' },
      ],
    });
    for (let i = 0; i < 100 && p.els['slow-slider'].value !== '0.66'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.sentMessages.filter((message) => message.type === 'GET_POPUP_STATE').length, 3, 'init makes the initial request, one immediate retry, and one delayed re-request');
  assert.equal(popup.els['slow-slider'].value, '0.66', 'popup eventually renders the converged supported state');
  assert.notEqual(popup.els['status-text'].textContent, 'Waiting for tab.', 'popup does not stay permanently Unsupported');
});

test('F1 (popup stale polling): init polls past the old retry cap and recovers without reopen', async () => {
  const stale = { ok: false, error: 'stale', queued: true };
  const { value: popup, rejections } = await withRejections(async () => {
    const p = createPopup({
      popupStateReplies: [
        stale, stale, stale, stale, stale,
        { ok: true, eligible: true, bypass: false, settings: { slow: 0.75, reverbIntensity: 0.3, volume: null }, siteKey: 'music.youtube.com' },
      ],
    });
    for (let i = 0; i < 160 && p.els['slow-slider'].value !== '0.75'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await settle();
    return p;
  });

  assert.deepEqual(rejections, []);
  assert.equal(popup.sentMessages.filter((message) => message.type === 'GET_POPUP_STATE').length, 6, 'popup keeps polling GET_POPUP_STATE past three stale replies until the correction lands');
  assert.equal(popup.els['slow-slider'].value, '0.75', 'popup renders the converged state without reopen');
  assert.notEqual(popup.els['status-text'].textContent, 'Waiting for tab.', 'popup is not stranded on the terminal waiting state');
});
