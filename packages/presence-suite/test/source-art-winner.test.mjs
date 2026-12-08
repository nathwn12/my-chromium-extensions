import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { createWorker } from "../background.js";
import { CLOCK_DETAILED, ENABLED_KEY, SETTINGS_KEY, SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC, STATUS_KEY, TABS_KEY } from "../config.js";
import { createChrome, mountSurface } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const BASE = 1_700_000_000_000;
const WATCH = "https://music.youtube.com/watch?v=abc12345678";
const CRUNCHY_URL = "https://www.crunchyroll.com/watch/G6VU774M5/episode";
const YT_ART = "https://i.ytimg.com/vi/abc12345678/maxresdefault.jpg";
const CRUNCHY_ART = "https://www.crunchyroll.com/crunchy-art.jpg";

function workerHarness(seed) {
  const state = {
    local: { [SETTINGS_KEY]: { clock: CLOCK_DETAILED, listenButton: false, albumButton: false } },
    session: { [TABS_KEY]: seed },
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
  const port = {
    posts: [],
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { this.posts.push(message); },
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
    alarms: { create() {}, get() { return null; }, onAlarm: { addListener() {} } },
    tabs: {
      async query() { return [{ id: 7, audible: true }]; },
      onRemoved: { addListener() {} },
    },
  };
  const worker = createWorker({ chrome: api, now: () => BASE, schedule: () => 1, cancel() {} });
  return { worker, activities: () => worker.status().activities };
}

async function makeSeed() {
  const state = {
    local: { [SETTINGS_KEY]: { clock: CLOCK_DETAILED, listenButton: false, albumButton: false } },
    session: {},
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
  const port = {
    posts: [],
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { this.posts.push(message); },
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
    alarms: { create() {}, get() { return null; }, onAlarm: { addListener() {} } },
    tabs: { onRemoved: { addListener() {} } },
  };
  const warm = createWorker({ chrome: api, now: () => BASE - 2000, schedule: () => 1, cancel() {} });
  warm.handleState(
    {
      t: "presence-state",
      source: SOURCE_YOUTUBE_MUSIC,
      state: {
        title: "Playing Song", channel: "Artist", mediaId: "abc12345678",
        trackUrl: WATCH, pageUrl: WATCH, paused: false, duration: 100,
        position: 10, at: BASE - 2000, artworkUrl: YT_ART,
      },
    },
    { id: "extension-under-test", frameId: 0, url: WATCH, tab: { id: 7, url: WATCH } }
  );
  warm.handleState(
    {
      t: "presence-state",
      source: SOURCE_CRUNCHY,
      state: {
        series: "Series", episodeTitle: "Episode", seasonNumber: 1,
        episodeNumber: 2, artworkUrl: CRUNCHY_ART, hasVideo: true,
        paused: false, visible: true, duration: 120, position: 10,
        at: BASE - 2000,
      },
    },
    { id: "extension-under-test", frameId: 0, url: CRUNCHY_URL, tab: { id: 5, url: CRUNCHY_URL } }
  );
  await warm.start();
  const seed = state.session[TABS_KEY];
  seed[SOURCE_YOUTUBE_MUSIC]["7"].rankAt = BASE - 3000;
  seed[SOURCE_CRUNCHY]["5"].entry.rankAt = BASE - 2000;
  seed[SOURCE_CRUNCHY]["5"].entry.updatedAt = BASE - 2000;
  seed[SOURCE_CRUNCHY]["5"].entry.videoFrameId = 0;
  seed[SOURCE_CRUNCHY]["5"].entry.top = {
    frameId: 0, series: "Series", episodeTitle: "Episode",
    seasonNumber: 1, episodeNumber: 2, artworkUrl: CRUNCHY_ART,
    hasVideo: true, paused: false, visible: true, duration: 120,
    position: 10, receivedAt: BASE - 2000,
  };
  return seed;
}

test("a live YT Music sample beats a stale restored Crunchyroll entry and owns the art", async () => {
  const seed = await makeSeed();
  const fx = workerHarness(seed);
  await fx.worker.start();
  fx.worker.handleTabActivated(5);
  const activities = fx.activities();
  assert.equal(activities[SOURCE_CRUNCHY], null, "the stale source loses the card");
  assert.ok(activities[SOURCE_YOUTUBE_MUSIC], "the live source owns the card");
  assert.equal(activities[SOURCE_YOUTUBE_MUSIC].assets.large_image, YT_ART, "the card art follows the winner");
});

test("no playing source publishes no assets", async () => {
  const fx = workerHarness({ [SOURCE_YOUTUBE_MUSIC]: {}, [SOURCE_CRUNCHY]: {} });
  await fx.worker.start();
  const activities = fx.activities();
  assert.equal(activities[SOURCE_YOUTUBE_MUSIC], null);
  assert.equal(activities[SOURCE_CRUNCHY], null);
});

function popupHarness(status) {
  const enabled = { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true };
  return createChrome({
    local: { [ENABLED_KEY]: enabled, [STATUS_KEY]: status },
    status: null,
  });
}

test("popup paints cached per-source art and keeps the text rows", async () => {
  const status = {
    bridgeState: "connected",
    updatedAt: Date.now(),
    activities: {
      [SOURCE_CRUNCHY]: { details: "Series", state: "S1 E2", assets: { large_image: CRUNCHY_ART } },
      [SOURCE_YOUTUBE_MUSIC]: { details: "Track", state: "Artist", assets: { large_image: YT_ART } },
    },
  };
  const chrome = popupHarness(status);
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    assert.equal(ui.doc.getElementById("crunchy-now").textContent, "Series");
    assert.equal(ui.doc.getElementById("youtube-music-detail").textContent, "Artist");
    assert.equal(ui.doc.getElementById("art-" + SOURCE_CRUNCHY).getAttribute("src"), CRUNCHY_ART);
    assert.equal(ui.doc.getElementById("art-" + SOURCE_YOUTUBE_MUSIC).getAttribute("src"), YT_ART);
  } finally {
    ui.unmount();
  }
});

test("popup hides art when the source has no activity", async () => {
  const status = {
    bridgeState: "connected",
    updatedAt: Date.now(),
    activities: {
      [SOURCE_CRUNCHY]: { details: "Series", state: "S1 E2" },
      [SOURCE_YOUTUBE_MUSIC]: null,
    },
  };
  const chrome = popupHarness(status);
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const crunchyArt = ui.doc.getElementById("art-" + SOURCE_CRUNCHY);
    const youtubeArt = ui.doc.getElementById("art-" + SOURCE_YOUTUBE_MUSIC);
    assert.equal(crunchyArt.hidden, true);
    assert.equal(crunchyArt.getAttribute("src"), null);
    assert.equal(youtubeArt.hidden, true);
    assert.equal(youtubeArt.getAttribute("src"), null);
  } finally {
    ui.unmount();
  }
});
