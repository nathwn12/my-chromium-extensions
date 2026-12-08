// Regression coverage for long steady YouTube Music play.
// The content script stays silent on a steady 1x playhead, so the worker must
// use the tab's confirmed audio state as liveness evidence instead of treating
// message silence as an expired tab.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ALARM_NAME,
  createWorker,
  IDLE_CLEAR_MS,
  TAB_TTL_MS,
  RESTORED_TTL_MS,
  wire,
} from "../background.js";
import {
  CLOCK_MINIMAL,
  LISTEN_SESSION_KEY,
  SETTINGS_KEY,
  SOURCE_YOUTUBE_MUSIC,
  TABS_KEY,
} from "../config.js";

const BASE = 1_700_000_000_000;
const SEC = Math.floor(BASE / 1000);
const WATCH = "https://music.youtube.com/watch?v=abcdefghijk";

function fakeChrome(t = BASE, { session = {}, local = {}, audibleTabs = [] } = {}) {
  const clock = { t };
  const state = { local: { [SETTINGS_KEY]: { clock: CLOCK_MINIMAL, listenButton: true, albumButton: true }, ...local }, session: { ...session } };
  const listeners = { message: [], alarm: [] };
  const port = {
    posts: [],
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { this.posts.push(message); },
    disconnect() {},
  };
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
  const api = {
    runtime: {
      id: "extension-under-test",
      lastError: undefined,
      connectNative: () => port,
      onMessage: { addListener(fn) { listeners.message.push(fn); } },
    },
    storage: {
      local: area("local"),
      session: area("session"),
      onChanged: { addListener() {} },
    },
    alarms: {
      create() {},
      get() { return null; },
      onAlarm: { addListener(fn) { listeners.alarm.push(fn); } },
    },
    tabs: {
      query: async () => audibleTabs.map((id) => ({ id, audible: true })),
      onRemoved: { addListener() {} },
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
    },
  };
  return { api, state, port, clock, listeners };
}

function musicState(extra = {}) {
  return {
    title: "Song", channel: "Artist", mediaId: "abcdefghijk",
    trackUrl: WATCH, pageUrl: WATCH, albumUrl: "https://music.youtube.com/browse/MPREabc",
    paused: false, duration: 100, position: 10, at: BASE,
    ...extra,
  };
}

function publish(fx, state) {
  for (const fn of fx.listeners.message) {
    fn(
      { t: "presence-state", source: SOURCE_YOUTUBE_MUSIC, state },
      { id: "extension-under-test", frameId: 0, tab: { id: 7, url: WATCH } },
      () => {}
    );
  }
}

function watchdog(fx) {
  for (const fn of fx.listeners.alarm) fn({ name: ALARM_NAME });
}

async function start(fx) {
  const worker = createWorker({
    chrome: fx.api, now: () => fx.clock.t,
    schedule: () => 1, cancel: () => {},
  });
  wire(worker, fx.api);
  await worker.start();
  return worker;
}

const card = (fx) => fx.port.posts.filter((m) => m.t === "activity").at(-1)?.activity ?? null;
const clears = (fx) => fx.port.posts.filter((m) => m.t === "activity" && m.activity === null);

test("a steady play keeps its card and clock past the 30-minute tab TTL", async () => {
  const fx = fakeChrome(BASE, { audibleTabs: [7] });
  const worker = await start(fx);
  publish(fx, musicState());
  worker.handleTabUpdated(7, { audible: true });
  assert.deepEqual(card(fx).timestamps, { start: SEC });

  const steps = Math.ceil((TAB_TTL_MS + 60_000) / 30_000);
  for (let i = 1; i <= steps; i += 1) {
    fx.clock.t = BASE + i * 30_000;
    watchdog(fx);
  }

  assert.equal(card(fx)?.details, "Song", "a confirmed-audible playing tab is never pruned");
  assert.deepEqual(card(fx).timestamps, { start: SEC }, "one listening clock spans the session");
  assert.equal(clears(fx).length, 0, "no clear during steady play");
});

test("a restored playing tab stays live past the restored TTL while audio is confirmed", async () => {
  const state = musicState({ at: BASE - 1000 });
  const fx = fakeChrome(BASE, {
    audibleTabs: [7],
    session: { [TABS_KEY]: { [SOURCE_YOUTUBE_MUSIC]: { 7: { state, at: BASE - 1000, rankAt: BASE - 1000 } } } },
    local: { [LISTEN_SESSION_KEY]: { anchorMs: BASE - 1000, lastSeenMs: BASE - 1000, pausedAtMs: null } },
  });
  await start(fx);
  assert.equal(card(fx)?.details, "Song");
  assert.equal("timestamps" in card(fx), false, "a hydrated card carries no timer");

  const steps = Math.ceil((RESTORED_TTL_MS + 60_000) / 30_000);
  for (let i = 1; i <= steps; i += 1) {
    fx.clock.t = BASE + i * 30_000;
    watchdog(fx);
  }

  assert.equal(card(fx)?.details, "Song", "a confirmed-audible restored tab outlives the TTL");
  assert.equal(clears(fx).length, 0, "no clear while audio is still live");
});

test("a silent paused tab still clears after the idle window", async () => {
  const fx = fakeChrome(BASE, { audibleTabs: [7] });
  const worker = await start(fx);
  publish(fx, musicState());
  worker.handleTabUpdated(7, { audible: true });
  fx.clock.t = BASE + 5_000;
  publish(fx, musicState({ paused: true, position: 15, at: fx.clock.t }));
  worker.handleTabUpdated(7, { audible: false });

  fx.clock.t = BASE + IDLE_CLEAR_MS + 60_000;
  watchdog(fx);

  assert.equal(card(fx), null, "real inactivity removes the card");
  assert.ok(clears(fx).length >= 1, "a clear reaches the native port");
});
