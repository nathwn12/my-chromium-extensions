// Two fail-safe gaps the orphan probe exposed:
//  1. a send that throws is swallowed, yet report() had already marked the
//     sample published, so the poll never retries; a second send that could
//     have delivered never happens.
//  2. a worker keeps a timed card whose end is long past while the content
//     script is silent, so a host reconnect refuses the expired pair and the
//     last frame freezes on Discord.
// Neither fix may touch a paused, minimal-clock or live-and-recovered card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOCK_MINIMAL, SETTINGS_KEY, SOURCE_YOUTUBE_MUSIC } from "../config.js";
import { createWorker, isExpiredCard } from "../background.js";

const dir = fileURLToPath(new URL("..", import.meta.url));
const code = readFileSync(join(dir, "content.js"), "utf8");

function add(map, type, fn) {
  (map[type] = map[type] || []).push(fn);
}

function timers(start = 1728000000000) {
  let nowMs = start;
  let seq = 0;
  const jobs = new Map();
  const arm = (fn, ms, repeat) => {
    const id = ++seq;
    jobs.set(id, { fn, at: nowMs + Math.max(0, ms), repeat: repeat ? Math.max(1, ms) : 0, id });
    return id;
  };
  return {
    now: () => nowMs,
    setTimeout: (fn, ms) => arm(fn, ms, false),
    setInterval: (fn, ms) => arm(fn, ms, true),
    clearTimeout: (id) => { jobs.delete(id); },
    clearInterval: (id) => { jobs.delete(id); },
    advance(ms) {
      const target = nowMs + ms;
      for (let guard = 0; guard < 5000; guard += 1) {
        let next = null;
        for (const job of jobs.values()) {
          if (job.at <= target && (!next || job.at < next.at || (job.at === next.at && job.id < next.id))) next = job;
        }
        if (!next) break;
        nowMs = next.at;
        if (next.repeat) next.at = nowMs + next.repeat;
        else jobs.delete(next.id);
        next.fn();
      }
      nowMs = target;
    },
  };
}

const A = { title: "Alpha", channel: "Artist", trackUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
  mediaId: "aaaaaaaaaaa", pageUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
  album: null, artworkUrl: null, artistUrl: null, albumUrl: null, views: null,
  paused: false, position: 10, duration: 200, playbackRate: 1 };

function harness({ failFirst = 0, invalidated = false } = {}) {
  const clock = timers();
  const listeners = Object.create(null);
  const sent = [];
  let state = A;
  let failures = failFirst;
  let attempts = 0;
  const doc = { readyState: "complete", visibilityState: "visible",
    addEventListener: (type, fn) => add(listeners, type, fn), removeEventListener: () => {} };
  const chrome = {
    runtime: {
      id: invalidated ? undefined : "ext",
      lastError: null,
      sendMessage: (message, cb) => {
        attempts += 1;
        if (invalidated) throw new Error("Extension context invalidated.");
        if (failures > 0) { failures -= 1; throw new Error("Could not establish connection. Receiving end does not exist."); }
        sent.push(JSON.parse(JSON.stringify(message)));
        if (cb) cb();
      },
    },
    storage: {
      local: { get: (_keys, cb) => cb({ enabled: { "youtube-music": true } }) },
      onChanged: { addListener: () => {} },
    },
  };
  const ctx = createContext({
    document: doc,
    window: { addEventListener: (type, fn) => add(listeners, type, fn) },
    chrome,
    navigator: {},
    location: { href: A.pageUrl },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite, URL,
    Date: { now: () => clock.now() },
    YoutubeExtract: {
      read: () => ({ ...state }),
      readTiming: () => ({ duration: state.duration, position: state.position, paused: state.paused, playbackRate: state.playbackRate }),
      sourceForLocation: () => "youtube-music",
      mediaSourceOf: () => null,
      clockAgreesOf: () => false,
      titleFallbackOf: () => false,
    },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(code, ctx);
  return {
    clock, sent,
    setState: (next) => { state = next; },
    fire: (type, event) => (listeners[type] || []).forEach((fn) => fn(event)),
    states: () => sent.filter((message) => message.t === "presence-state"),
    attempts: () => attempts,
    video: { tagName: "VIDEO" },
  };
}

test("a failed delivery is retried by the next tick instead of being lost", () => {
  const h = harness({ failFirst: 1 });
  assert.equal(h.states().length, 0, "the boot send failed");
  h.clock.advance(1000);
  assert.equal(h.states().length, 1, "the poll re-sends the same sample once the send works");
  assert.equal(h.states()[0].state.title, "Alpha");
});

test("an invalidated extension context stops the poll instead of throwing every second", () => {
  const h = harness({ invalidated: true });
  const first = h.attempts();
  assert.ok(first >= 1, "the boot send was attempted");
  h.clock.advance(10000);
  assert.equal(h.attempts(), first, "no further sends after the context is gone");
});

function fakeWorkerChrome(clock) {
  const state = { local: {}, session: {} };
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

async function workerHarness(settings) {
  const clock = timers();
  const chrome = fakeWorkerChrome(clock);
  if (settings) chrome.state.local[SETTINGS_KEY] = settings;
  const worker = createWorker({ chrome: chrome.api, now: () => clock.now(), schedule: clock.setTimeout, cancel: clock.clearTimeout });
  await worker.start();
  for (const fn of [...chrome.listeners]) fn({ t: "ack", ok: true, transport: "discord-ipc" });
  const sender = { id: "ext", frameId: 0, url: A.pageUrl, tab: { id: 7, url: A.pageUrl } };
  const send = (state) => worker.handleMessage({ t: "presence-state", source: SOURCE_YOUTUBE_MUSIC, state: { ...state, at: clock.now() } }, sender);
  return {
    clock, chrome, worker, send,
    frames: () => chrome.port.posts.filter((message) => message.t === "activity"),
    activity: () => worker.status().activities[SOURCE_YOUTUBE_MUSIC],
  };
}

test("a timed card whose end is long past is cleared, not kept as expired presence", async () => {
  const h = await workerHarness();
  h.send({ ...A, position: 170, duration: 180 });
  assert.equal(h.activity()?.details, "Alpha");
  const first = h.frames().length;
  h.clock.advance(120000);
  h.worker.handleAlarm({ name: "presence-watchdog" });
  assert.equal(h.activity(), null, "the expired card is dropped instead of stored");
  assert.ok(h.frames().length > first, "a clear reaches the host");
});

test("a fresh sample after the expiry publishes again", async () => {
  const h = await workerHarness();
  h.send({ ...A, position: 170, duration: 180 });
  h.clock.advance(120000);
  h.worker.handleAlarm({ name: "presence-watchdog" });
  assert.equal(h.activity(), null);
  h.send({ ...A, position: 5, duration: 180 });
  assert.equal(h.activity()?.details, "Alpha", "a recovered tab publishes at once");
  assert.ok(h.activity().timestamps.end * 1000 > h.clock.now(), "with a live pair");
});

test("a paused minimal-clock card and a live mid-song card are never expired", async () => {
  assert.equal(isExpiredCard({ timestamps: { start: 1 } }, 10_000_000), false, "minimal has no end");
  assert.equal(isExpiredCard(null, 10_000_000), false, "no card is not an expired card");
  const live = { timestamps: { start: Math.floor(Date.now() / 1000), end: Math.floor(Date.now() / 1000) + 200 } };
  assert.equal(isExpiredCard(live, Date.now()), false, "a live pair stays");
  const paused = await workerHarness({ clock: CLOCK_MINIMAL });
  paused.send({ ...A, paused: true, position: 10, duration: 200 });
  assert.equal(paused.activity()?.details, "Alpha", "the minimal paused look is kept");
  paused.clock.advance(120000);
  paused.worker.handleAlarm({ name: "presence-watchdog" });
  assert.equal(paused.activity()?.details, "Alpha", "and it is still kept while the stop window has not run out");
});
