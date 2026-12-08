import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { createWorker } from "../background.js";
import { CLOCK_MINIMAL, SETTINGS_KEY, SOURCE_CRUNCHY } from "../config.js";
import { buildActivity as buildCrunchy } from "../sources/crunchy/activity.js";
import { createChrome, mountSurface } from "./helpers/fake-ui.mjs";

const BASE = Math.floor(Date.now() / 1000) * 1000;
const CRUNCHY_URL = "https://www.crunchyroll.com/watch/G6VU774M5/beerus";

function crunchyState(extra = {}) {
  return {
    series: "Dragon Ball Super",
    episodeTitle: "Beerus",
    seasonNumber: 1,
    episodeNumber: 8,
    artworkUrl: "https://img.crunchyroll.com/art.jpg",
    seriesUrl: "https://www.crunchyroll.com/series/G6VU774M5",
    episodeUrl: CRUNCHY_URL,
    paused: false,
    duration: 240,
    position: 60,
    hasVideo: true,
    visible: true,
    ...extra,
  };
}

function fakeChrome() {
  const writes = [];
  const listeners = [];
  const state = { local: {}, session: {} };
  const area = (name) => ({
    async get(keys) {
      if (keys == null) return { ...state[name] };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (key in state[name]) out[key] = state[name][key];
      return out;
    },
    async set(values) {
      writes.push({ area: name, values: { ...values } });
      Object.assign(state[name], values);
    },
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
      onMessage: { addListener(fn) { listeners.push(fn); } },
    },
    storage: {
      local: area("local"),
      session: area("session"),
      onChanged: { addListener() {}, removeListener() {} },
    },
    alarms: {
      create() {},
      get(name, cb) { if (typeof cb === "function") cb(null); return null; },
      onAlarm: { addListener() {}, removeListener() {} },
    },
    tabs: { onRemoved: { addListener() {}, removeListener() {} } },
  };
  return { api, writes, state, port };
}

function sendCrunchy(worker, state) {
  worker.handleMessage(
    { t: "presence-state", source: SOURCE_CRUNCHY, state },
    {
      id: "extension-under-test",
      frameId: 0,
      url: CRUNCHY_URL,
      tab: { id: 7, url: CRUNCHY_URL },
    }
  );
}

// Regression for the owner report: minimal YouTube Music display settings must
// never thin out the Crunchyroll card. Crunchyroll obeys only its own keys;
// its defaults keep the full card that shipped before those keys existed.
test("minimal YouTube Music displaySettings still emits a fully detailed Crunchyroll card", async () => {
  const chrome = fakeChrome();
  chrome.state.local[SETTINGS_KEY] = {
    clock: CLOCK_MINIMAL, listenButton: false, albumButton: false,
  };
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  await worker.start();
  sendCrunchy(worker, crunchyState());

  const card = worker.status().activities[SOURCE_CRUNCHY];
  assert.ok(card, "a playing Crunchyroll tab publishes a card");
  assert.equal(card.type, 3, "WATCHING, not LISTENING");
  assert.equal(card.details, "Dragon Ball Super", "details is the series name only");
  assert.equal(card.state, "S1E8 - Beerus", "badge plus episode title, no progress clock");
  assert.deepEqual(card.timestamps, {
    start: Math.floor(BASE / 1000) - 60,
    end: Math.floor(BASE / 1000) + 180,
  }, "integer-second elapsed/end timestamps ignore the minimal clock");
  assert.deepEqual(card.assets, {
    large_image: "https://img.crunchyroll.com/art.jpg",
    large_text: "Dragon Ball Super \u00b7 S1",
  }, "artwork and series tooltip are always present");
  assert.deepEqual(card.buttons, [
    { label: "Watch on Crunchyroll", url: CRUNCHY_URL },
    { label: "View Series", url: "https://www.crunchyroll.com/series/G6VU774M5" },
  ], "no YouTube Music setting can drop a Crunchyroll button");
});

test("Crunchyroll display settings drop its own watch button and timestamps", async () => {
  const chrome = fakeChrome();
  chrome.state.local[SETTINGS_KEY] = {
    clock: CLOCK_MINIMAL, listenButton: true, albumButton: true,
    crunchyWatchButton: false, crunchySeriesButton: true, crunchyTimestamps: false,
  };
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  await worker.start();
  sendCrunchy(worker, crunchyState());

  const card = worker.status().activities[SOURCE_CRUNCHY];
  assert.ok(card, "a playing Crunchyroll tab publishes a card");
  assert.deepEqual(card.buttons, [
    { label: "View Series", url: "https://www.crunchyroll.com/series/G6VU774M5" },
  ], "only the series button remains");
  assert.equal("timestamps" in card, false, "crunchy timestamps switch off drops the pair");
});

// The builder takes Crunchyroll-only options as its third argument. YouTube
// Music keys in that object cannot change the payload.
test("the Crunchyroll builder respects crunchy keys and ignores YouTube Music keys", () => {
  assert.equal(buildCrunchy.length, 3, "signature is (state, now, options)");
  const clean = buildCrunchy(crunchyState(), BASE);
  assert.deepEqual(
    buildCrunchy(crunchyState(), BASE, {
      clock: CLOCK_MINIMAL,
      listenButton: false,
      albumButton: false,
      synopsis: true,
      start: 123,
    }),
    clean,
    "YouTube Music keys cannot change the Crunchyroll payload"
  );
  const thinned = buildCrunchy(crunchyState(), BASE, {
    watchButton: false, seriesButton: false, timestamps: false,
  });
  assert.equal("buttons" in thinned, false, "both crunchy buttons off leaves no buttons field");
  assert.equal("timestamps" in thinned, false, "crunchy timestamps off drops the pair");
});

// Settings are per-site: YouTube Music switches sit in their group, and the
// Crunchyroll group carries only Crunchyroll switches.
test("options has two per-site groups with Crunchyroll toggles in its own group", async () => {
  const dir = fileURLToPath(new URL("..", import.meta.url));
  const chrome = createChrome({});
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const groups = ui.doc.querySelectorAll("section[data-group]");
    assert.equal(groups.length, 2, "two named per-site groups");
    assert.deepEqual(groups.map((group) => group.dataset.group), [
      "youtube-music", "crunchy",
    ]);
    const youtube = groups[0];
    for (const id of ["clock-detailed", "button-listen", "button-album"]) {
      assert.ok(youtube.querySelector("#" + id), id + " lives in the YouTube Music group");
    }
    const crunchy = groups[1];
    for (const id of ["crunchy-timestamps", "crunchy-watch-button", "crunchy-series-button"]) {
      assert.ok(crunchy.querySelector("#" + id), id + " lives in the Crunchyroll group");
    }
    assert.match(crunchy.textContent, /apply to Crunchyroll only/i);
    assert.doesNotMatch(crunchy.textContent, /always shows full details/i);
  } finally {
    ui.unmount();
  }
});
