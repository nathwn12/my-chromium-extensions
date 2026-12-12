// Slowed Reverb routes audio through WebAudio, so the media element is muted
// and chrome reports the tab inaudible while it plays. A non-1x, paused:false
// sample is still playback, and must keep the card and its ranking; a silent
// or paused tab must not, and a 1x sample keeps the old audible requirement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOCK_DETAILED, SETTINGS_KEY, SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC } from "../config.js";
import { createWorker, TAB_TTL_MS } from "../background.js";

const BASE = 1_700_000_000_000;
const WATCH = "https://music.youtube.com/watch?v=abc12345678";
const CRUNCHY_URL = "https://www.crunchyroll.com/watch/G6VU774M5/episode";

function clockAt(start) {
  let nowMs = start;
  return { now: () => nowMs, set(ms) { nowMs = ms; }, advance(ms) { nowMs += ms; } };
}

function fakeChrome(clock, local = {}) {
  const state = { local: { ...local }, session: {} };
  const area = (name) => ({
    get: async (keys) => {
      if (keys == null) return { ...state[name] };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (key in state[name]) out[key] = state[name][key];
      return out;
    },
    set: async (values) => { Object.assign(state[name], values); },
  });
  const listeners = [];
  const port = {
    posts: [],
    onMessage: { addListener: (fn) => listeners.push(fn), removeListener: () => {} },
    onDisconnect: { addListener: () => {}, removeListener: () => {} },
    postMessage(message) { this.posts.push(JSON.parse(JSON.stringify(message))); },
    disconnect() {},
  };
  const api = {
    runtime: { id: "ext", lastError: undefined, connectNative: () => port, onMessage: { addListener: () => {} } },
    storage: { local: area("local"), session: area("session"), onChanged: { addListener: () => {} } },
    alarms: { create() {}, get: (name, cb) => { if (cb) cb(null); return null; }, onAlarm: { addListener: () => {} } },
    tabs: { onRemoved: { addListener: () => {} } },
  };
  return { api, port, listeners, state };
}

async function harness({ audible = true } = {}) {
  const clock = clockAt(BASE);
  const chrome = fakeChrome(clock, { [SETTINGS_KEY]: { clock: CLOCK_DETAILED } });
  const worker = createWorker({ chrome: chrome.api, now: clock.now, schedule: () => 1, cancel: () => {} });
  await worker.start();
  for (const fn of [...chrome.listeners]) fn({ t: "ack", ok: true, transport: "discord-ipc" });
  const youtubeSender = { id: "ext", frameId: 0, url: WATCH, tab: { id: 7, url: WATCH } };
  const crunchySender = { id: "ext", frameId: 0, url: CRUNCHY_URL, tab: { id: 8, url: CRUNCHY_URL } };
  // A tab is tracked only once it reports, so the audible flag is set after.
  const setAudible = (tabId, value) => worker.handleTabUpdated(tabId, { audible: value });
  return {
    clock, worker, setAudible,
    music(state) {
      worker.handleMessage({ t: "presence-state", source: SOURCE_YOUTUBE_MUSIC, state: { ...state, at: clock.now() } }, youtubeSender);
    },
    crunchy(state) {
      worker.handleMessage({ t: "presence-state", source: SOURCE_CRUNCHY, state: { ...state, at: clock.now() } }, crunchySender);
    },
    activity: () => worker.status().activities[SOURCE_YOUTUBE_MUSIC],
    crunchyActivity: () => worker.status().activities[SOURCE_CRUNCHY],
    alarm: () => worker.handleAlarm({ name: "presence-watchdog" }),
    frames: () => chrome.port.posts.filter((m) => m.t === "activity"),
  };
}

const slowed = {
  title: "Song", channel: "Artist", mediaId: "abc12345678", trackUrl: WATCH, pageUrl: WATCH,
  album: null, artworkUrl: null, artistUrl: null, albumUrl: null, views: null,
  paused: false, playbackRate: 0.75, position: 40, duration: 200,
};

const crunchyPaused = {
  series: "Series", episodeTitle: "Episode", seasonNumber: 1, episodeNumber: 2,
  hasVideo: true, paused: true, duration: 120, position: 10, visible: true,
};

test("a slowed, inaudible tab keeps following the track across the stale window", async () => {
  const h = await harness({ audible: false });
  h.music(slowed);
  h.setAudible(7, false);
  h.crunchy(crunchyPaused);
  const before = h.frames().length;
  h.clock.advance(3000);
  h.music({ ...slowed, position: 42.25 });
  h.alarm();
  assert.equal(h.activity()?.details, "Song", "the slowed tab keeps the card");
  assert.ok(h.frames().length > before, "and it still reaches the host after the stale window");
  const frame = h.frames().at(-1);
  const span = frame.activity.timestamps.end - frame.activity.timestamps.start;
  assert.ok(span >= 266 && span <= 267, "the span stays the whole track at 0.75x: " + span);
});

test("a slowed, inaudible play survives the tab TTL and the idle window", async () => {
  const h = await harness({ audible: false });
  h.music(slowed);
  h.setAudible(7, false);
  let position = 40;
  for (let step = 0; step < 240; step += 1) {          // 10 minutes at the 2.5 s re-anchor cadence
    h.clock.advance(2500);
    position += 1.875;
    h.music({ ...slowed, position });
    h.alarm();
  }
  h.clock.advance(TAB_TTL_MS + 60_000);
  h.music({ ...slowed, position: position + 45 });
  h.alarm();
  assert.equal(h.activity()?.details, "Song", "a continuously slowed play is never pruned");
});

test("an inaudible 1x sample still ages out, and a paused slowed sample never holds a card", async () => {
  const h = await harness({ audible: false });
  h.music({ ...slowed, playbackRate: 1, position: 40 });
  assert.equal(h.activity()?.details, "Song");
  h.clock.advance(TAB_TTL_MS + 1000);
  h.alarm();
  assert.equal(h.activity(), null, "an inaudible 1x tab is not liveness evidence");

  const p = await harness({ audible: false });
  p.music({ ...slowed, paused: true });
  assert.equal(p.activity(), null, "a paused slowed sample publishes nothing");
});
