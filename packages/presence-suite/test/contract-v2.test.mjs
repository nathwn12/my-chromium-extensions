import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { RESTORED_TTL_MS, createCoalescingLimiter, createWorker } from "../background.js";
import { buildActivity as buildCrunchy } from "../sources/crunchy/activity.js";
import { isAdBreak, resolveTab } from "../sources/crunchy/frame-merge.js";
import { clientIdKey, ENABLED_KEY, SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC, TABS_KEY } from "../config.js";

const BASE = 1700000000000;
const dir = fileURLToPath(new URL("..", import.meta.url));
const contentCode = readFileSync(join(dir, "content.js"), "utf8");

function fakeWorker({ local = {}, session = {}, now } = {}) {
  let clock = BASE;
  const tick = now || (() => clock);
  const portListeners = [];
  const posts = [];
  const state = { local: { ...local }, session: { ...session } };
  const area = (name) => ({
    async get(keys) {
      if (keys == null) return { ...state[name] };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (key in state[name]) out[key] = state[name][key];
      return out;
    },
    async set(values) { Object.assign(state[name], values); },
  });
  const port = {
    onMessage: { addListener(fn) { portListeners.push(fn); }, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { posts.push(message); },
    disconnect() {},
  };
  const api = {
    runtime: {
      id: "extension-under-test",
      lastError: undefined,
      connectNative() { return port; },
      onMessage: { addListener() {} },
    },
    storage: {
      local: area("local"),
      session: area("session"),
      onChanged: { addListener() {} },
    },
    alarms: {
      create() {},
      get(name, cb) { if (typeof cb === "function") cb(null); return null; },
      onAlarm: { addListener() {} },
    },
    tabs: { onRemoved: { addListener() {} } },
  };
  const worker = createWorker({ chrome: api, now: tick, schedule: () => 1, cancel: () => {} });
  return {
    worker, posts, state,
    advance(ms) { clock += ms; },
    async start() { await worker.start(); },
    connect() { for (const fn of portListeners) fn({ t: "status", state: "connected", sources: {} }); },
    hello() { return posts.find((message) => message.t === "hello"); },
    hellos() { return posts.filter((message) => message.t === "hello"); },
    activities() { return posts.filter((message) => message.t === "activity"); },
    sendState(source, tabId, url, value) {
      worker.handleMessage(
        { t: "presence-state", source, state: value },
        { id: "extension-under-test", frameId: 0, url, tab: { id: tabId, url } }
      );
    },
  };
}

function limiterHarness(overrides = {}) {
  let clock = 0;
  let nextId = 0;
  const jobs = [];
  const sent = [];
  const limiter = createCoalescingLimiter({
    max: 5,
    windowMs: 20000,
    minGapMs: 1000,
    send: (payload) => sent.push({ at: clock, payload }),
    now: () => clock,
    schedule: (fn, ms) => {
      const job = { id: ++nextId, fn, at: clock + ms, cancelled: false, fired: false };
      jobs.push(job);
      return job;
    },
    cancel: (job) => { if (job) job.cancelled = true; },
    ...overrides,
  });
  return {
    limiter, sent, jobs,
    setClock(value) { clock = value; },
    advance(to) {
      clock = to;
      for (;;) {
        const due = jobs
          .filter((job) => !job.cancelled && !job.fired && job.at <= clock)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) return;
        due.fired = true;
        due.fn();
      }
    },
  };
}

test("ten pushes in twenty seconds send at most five frames, with the forced clear counted", () => {
  const h = limiterHarness();
  for (let i = 0; i < 10; i += 1) {
    h.setClock(i * 1000);
    const payload = i === 1
      ? { source: SOURCE_CRUNCHY, activity: null }
      : { source: SOURCE_YOUTUBE_MUSIC, activity: { details: "T" + i } };
    h.limiter.push(payload, { force: i === 1 });
  }
  h.advance(19999);
  const window = h.sent.filter((entry) => entry.at < 20000);
  assert.equal(window.length, 5, "Discord's 5/20 s cap includes clears");
  assert.ok(window.some((entry) => entry.payload.activity === null), "the clear was not dropped");
  for (let i = 1; i < window.length; i += 1) {
    assert.ok(window[i].at - window[i - 1].at >= 1000, "at least one second between sends");
  }
});

test("saved client id overrides reach the host in hello and reset re-hellos without them", async () => {
  const h = fakeWorker({ local: { [clientIdKey(SOURCE_CRUNCHY)]: "123456789012345678" } });
  await h.start();
  assert.deepEqual(h.hello().clientIds, { crunchy: "123456789012345678" });

  h.worker.handleStorageChange({ [clientIdKey(SOURCE_CRUNCHY)]: { newValue: null } }, "local");
  assert.equal(h.hellos().length, 2, "storage change re-sends hello");
  assert.equal("clientIds" in h.hellos()[1], false, "an empty map is omitted");

  h.worker.handleStorageChange({
    [clientIdKey(SOURCE_YOUTUBE_MUSIC)]: { newValue: "987654321098765432" },
  }, "local");
  assert.deepEqual(h.hellos()[2].clientIds, { "youtube-music": "987654321098765432" });
});

test("a restored-only playing tab publishes a text card with no timestamps", async () => {
  const watch = "https://music.youtube.com/watch?v=abcdefghijk";
  const state = {
    title: "Restored", channel: "Artist", mediaId: "abcdefghijk",
    trackUrl: watch, pageUrl: watch, paused: false,
    position: 10, duration: 100, at: BASE - 1000,
  };
  const session = { [TABS_KEY]: { [SOURCE_YOUTUBE_MUSIC]: { 7: { state, at: BASE - 1000, rankAt: BASE - 1000 } } } };
  const h = fakeWorker({ session });
  await h.start();
  h.connect();
  const card = h.worker.status().activities[SOURCE_YOUTUBE_MUSIC];
  assert.equal(card.details, "Restored", "hydrated text is publishable");
  assert.equal("timestamps" in card, false, "no clock until a fresh sample");
  const frame = h.activities().at(-1);
  assert.equal(frame.activity.details, "Restored");
  assert.equal("timestamps" in frame.activity, false);
});

test("a restored card expires and never outranks a live playing tab", async () => {
  const watch = "https://music.youtube.com/watch?v=abcdefghijk";
  const state = {
    title: "Restored", channel: "Artist", mediaId: "abcdefghijk",
    trackUrl: watch, pageUrl: watch, paused: false,
    position: 10, duration: 100, at: BASE - 1000,
  };
  const session = {
    [TABS_KEY]: { [SOURCE_YOUTUBE_MUSIC]: { 7: { state, at: BASE - 1000, rankAt: BASE + 100000 } } },
  };
  const h = fakeWorker({ session });
  await h.start();
  h.connect();
  const restoredCard = h.worker.status().activities[SOURCE_YOUTUBE_MUSIC];
  assert.equal(restoredCard.details, "Restored");
  assert.equal("timestamps" in restoredCard, false, "a restored card carries no timestamps");

  h.sendState(SOURCE_YOUTUBE_MUSIC, 9, watch, { ...state, title: "Live", at: BASE });
  assert.equal(
    h.worker.status().activities[SOURCE_YOUTUBE_MUSIC].details,
    "Live",
    "a live playing tab outranks a restored one"
  );

  h.advance(RESTORED_TTL_MS + 1);
  h.worker.handleTabRemoved(9);
  assert.equal(h.worker.status().activities[SOURCE_YOUTUBE_MUSIC], null, "an expired restored card is not published");
});

test("a clear while the bridge is down is re-posted on reconnect", async () => {
  const h = fakeWorker();
  await h.start();
  h.worker.handleStorageChange({
    [ENABLED_KEY]: { [SOURCE_CRUNCHY]: { newValue: { crunchy: false, "youtube-music": false } } },
  }, "local");
  assert.equal(h.activities().length, 0, "no send while the bridge is down");
  h.connect();
  assert.equal(h.activities().at(-1).activity, null, "the clear intent survived");
});

test("two tabs of one site publish one source card from the newest playing tab", async () => {
  const watch = "https://music.youtube.com/watch?v=abcdefghijk";
  const h = fakeWorker();
  await h.start();
  h.connect();
  const base = {
    channel: "Artist", mediaId: "abcdefghijk", trackUrl: watch, pageUrl: watch,
    paused: false, duration: 100,
  };
  h.sendState(SOURCE_YOUTUBE_MUSIC, 7, watch, { ...base, title: "First", position: 5, at: BASE });
  h.advance(1);
  h.sendState(SOURCE_YOUTUBE_MUSIC, 8, watch, { ...base, title: "Second", position: 6, at: BASE + 1 });
  assert.equal(h.worker.status().activities[SOURCE_YOUTUBE_MUSIC].details, "Second");
  assert.equal(h.worker.status().activities[SOURCE_CRUNCHY], null);
});

test("two profiles on one client id keep independent state and identical hellos", async () => {
  const override = "123456789012345678";
  const a = fakeWorker({ local: { [clientIdKey(SOURCE_YOUTUBE_MUSIC)]: override } });
  const b = fakeWorker({ local: { [clientIdKey(SOURCE_YOUTUBE_MUSIC)]: override } });
  await Promise.all([a.start(), b.start()]);
  assert.deepEqual(a.hello().clientIds, b.hello().clientIds);
  a.worker.handleStorageChange({
    [ENABLED_KEY]: { newValue: { crunchy: false, "youtube-music": true } },
  }, "local");
  assert.equal(a.worker.status().enabled[SOURCE_CRUNCHY], false);
  assert.equal(b.worker.status().enabled[SOURCE_CRUNCHY], true);
});

function contentHarness(initialState, initialTiming) {
  const listeners = Object.create(null);
  const intervals = [];
  const sent = [];
  let nowMs = BASE;
  let state = initialState;
  let timing = initialTiming;
  let reads = 0;
  let timingReads = 0;
  const add = (map, type, fn) => { (map[type] = map[type] || []).push(fn); };
  const doc = {
    readyState: "complete",
    visibilityState: "visible",
    addEventListener: (type, fn) => add(listeners, type, fn),
  };
  const win = { addEventListener: () => {} };
  const chrome = {
    runtime: {
      lastError: null,
      sendMessage: (message, cb) => { sent.push(message); if (cb) cb(); },
    },
    storage: {
      local: { get: (_keys, cb) => cb({ enabled: { "youtube-music": true } }) },
      onChanged: { addListener: () => {} },
    },
  };
  const ctx = createContext({
    document: doc,
    window: win,
    chrome,
    navigator: {},
    location: { href: "https://music.youtube.com/watch?v=aaaaaaaaaaa" },
    setInterval: (fn, ms) => { const job = { fn, ms }; intervals.push(job); return intervals.length; },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    console, Date: { now: () => nowMs }, JSON, Math, String, Number, Boolean, Object, Array, isFinite,
    YoutubeExtract: {
      read: () => { reads += 1; return { ...state }; },
      readTiming: () => { timingReads += 1; return { ...timing }; },
      sourceForLocation: () => "youtube-music",
      mediaSourceOf: () => null,
      clockAgreesOf: () => false,
    },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(contentCode, ctx);
  return {
    sent,
    reads: () => reads,
    timingReads: () => timingReads,
    advance(ms) { nowMs += ms; },
    setTiming(next) {
      timing = next;
      state = { ...state, position: next.position, paused: next.paused,
        playbackRate: next.playbackRate, duration: next.duration };
    },
    tick() { for (const job of intervals) job.fn(); },
  };
}

const SONG = {
  title: "Song", channel: "Artist", mediaId: "aaaaaaaaaaa",
  trackUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
  paused: false, position: 10, duration: 200, playbackRate: 1,
};

test("a steady tick re-reads only progress and keeps the cached static fields", () => {
  const h = contentHarness(SONG, { position: 10, duration: 200, paused: false, playbackRate: 1 });
  const before = h.reads();
  for (let i = 1; i <= 6; i += 1) {
    h.advance(1000);
    h.setTiming({ position: 10 + i, duration: 200, paused: false, playbackRate: 1 });
    h.tick();
  }
  assert.equal(h.reads(), before, "the full extractor is not re-run while the media id holds");
  assert.ok(h.timingReads() >= 6, "progress is re-read each tick");
  assert.equal(h.sent.length, 1, "a steady playhead is silent");
});

test("a 2x session re-anchors at most once per 2500ms", () => {
  const fast = { ...SONG, playbackRate: 2 };
  const h = contentHarness(fast, { position: 10, duration: 200, paused: false, playbackRate: 2 });
  const boot = h.sent.length;
  for (let i = 1; i <= 5; i += 1) {
    h.advance(1000);
    h.setTiming({ position: 10 + 2 * i, duration: 200, paused: false, playbackRate: 2 });
    h.tick();
  }
  const reanchors = h.sent.filter((message) => message.t === "presence-state").length - boot;
  assert.ok(reanchors <= 2, "five seconds at 2x cannot re-anchor five times");
});

test("a 75 second ad against a 300 second episode is detected and an unresolved pair is untimed", () => {
  assert.equal(isAdBreak({ paused: false, duration: 75 }, 300), true);
  assert.equal(isAdBreak({ paused: false, duration: 75 }, 300, true), false);
  const frame = (frameId, extra) => ({
    frameId, series: null, episodeTitle: null, seasonNumber: null, episodeNumber: null,
    artworkUrl: null, seriesUrl: null, episodeUrl: null, synopsis: null,
    duration: null, position: null, paused: null, playbackRate: null,
    hasVideo: false, visible: true, signals: [], receivedAt: BASE, ...extra,
  });
  const entry = {
    tabId: 1,
    top: frame(0, { series: "Series", episodeTitle: "Episode", paused: false, receivedAt: BASE }),
    frames: { 1: frame(1, {
      series: "Series", episodeTitle: "Episode", hasVideo: true, paused: false,
      playbackRate: 1, duration: 75, position: 1, receivedAt: BASE + 1,
    }) },
    knownDuration: 300,
    lastTopIdentity: JSON.stringify(["Series", "Episode", null, null, null, null, null]),
    videoFrameId: 1,
    updatedAt: BASE + 1,
    rankAt: BASE + 1,
  };
  const resolved = resolveTab(entry, BASE + 1);
  assert.equal(resolved.adBreak, false, "the video frame names the current episode");
  assert.equal(resolved.timingUnresolved, true, "the disagreeing length is not published");
  const card = buildCrunchy({
    series: "Series", paused: false, duration: 75, position: 1, timingUnresolved: true,
  }, BASE);
  assert.equal("timestamps" in card, false, "no bar until the length is resolved");
});
