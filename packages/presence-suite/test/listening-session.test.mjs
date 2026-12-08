// The minimal clock is one listening session, held in storage.local across
// MV3 suspension, extension reloads and browser restarts. Every assertion
// reads the outgoing native-port payload or the stored anchor; no browser,
// no network, no timers.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ALARM_NAME,
  createWorker,
  IDLE_CLEAR_MS,
  LISTEN_GRACE_MS,
  LISTEN_PERSIST_INTERVAL_MS,
  wire,
} from "../background.js";
import {
  CLOCK_DETAILED,
  CLOCK_MINIMAL,
  LISTEN_SESSION_KEY,
  SETTINGS_KEY,
  SOURCE_CRUNCHY,
  SOURCE_YOUTUBE_MUSIC,
  TABS_KEY,
} from "../config.js";

const BASE = 1_700_000_000_000;
const SEC = Math.floor(BASE / 1000);
const WATCH = "https://music.youtube.com/watch?v=abc12345678";
const OTHER = "https://music.youtube.com/watch?v=bbbbbbbbbbb";
const MINIMAL_SETTINGS = { clock: CLOCK_MINIMAL, listenButton: true, albumButton: true };
const DETAILED_SETTINGS = { clock: CLOCK_DETAILED, listenButton: true, albumButton: true };

function fakeChrome(t = BASE) {
  const clock = { t };
  const state = { local: { [SETTINGS_KEY]: { ...MINIMAL_SETTINGS } }, session: {} };
  const writes = [];
  const installed = [];
  const timers = [];
  let nextHandle = 1;
  const schedule = (fn, ms) => {
    const handle = nextHandle++;
    timers.push({ handle, at: clock.t + ms, fn });
    return handle;
  };
  const cancel = (handle) => {
    const index = timers.findIndex((timer) => timer.handle === handle);
    if (index >= 0) timers.splice(index, 1);
  };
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
    async set(values) {
      writes.push({ area: name, values: { ...values } });
      Object.assign(state[name], values);
    },
  });
  const api = {
    runtime: {
      id: "extension-under-test",
      lastError: undefined,
      connectNative: () => port,
      onMessage: { addListener() {} },
      onInstalled: { addListener(fn) { installed.push(fn); } },
    },
    storage: {
      local: area("local"),
      session: area("session"),
      onChanged: { addListener() {} },
    },
    alarms: { create() {}, get() { return null; }, onAlarm: { addListener() {} } },
    tabs: { onRemoved: { addListener() {} } },
  };
  return {
    api, state, port, clock, writes, installed, schedule, cancel,
    flushTimers() {
      const target = clock.t;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) { clock.t = target; return; }
        clock.t = due.at;
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    },
  };
}

function musicState(extra = {}) {
  return {
    title: "Song", channel: "Artist", mediaId: "abc12345678",
    trackUrl: WATCH, pageUrl: WATCH, albumUrl: "https://music.youtube.com/browse/MPREabc",
    paused: false, duration: 100, position: 10, at: BASE,
    ...extra,
  };
}

function sendMusic(worker, state, url = WATCH) {
  worker.handleState(
    { t: "presence-state", source: SOURCE_YOUTUBE_MUSIC, state },
    { id: "extension-under-test", frameId: 0, url, tab: { id: 7, url } }
  );
}

async function workerAt(fx) {
  const worker = createWorker({ chrome: fx.api, now: () => fx.clock.t, schedule: fx.schedule, cancel: fx.cancel });
  await worker.start();
  return worker;
}

/** A worker driven only through the listeners wire() registers at module load. */
async function wiredAt(fx) {
  const listeners = { message: [], alarm: [], port: [] };
  fx.api.runtime.onMessage.addListener = (fn) => listeners.message.push(fn);
  fx.api.alarms.onAlarm.addListener = (fn) => listeners.alarm.push(fn);
  fx.port.onMessage.addListener = (fn) => listeners.port.push(fn);
  const worker = createWorker({ chrome: fx.api, now: () => fx.clock.t, schedule: fx.schedule, cancel: fx.cancel });
  wire(worker, fx.api);
  await worker.start();
  return { worker, listeners };
}

function publishMusic(fx, listeners, extra = {}, url = WATCH) {
  const state = musicState({ ...extra, at: fx.clock.t });
  for (const fn of listeners.message) {
    fn(
      { t: "presence-state", source: SOURCE_YOUTUBE_MUSIC, state },
      { id: "extension-under-test", frameId: 0, tab: { id: 7, url } },
      () => {}
    );
  }
}

function fireAlarm(fx, listeners) {
  for (const fn of listeners.alarm) fn({ name: ALARM_NAME });
}

const stored = (fx) => fx.state.local[LISTEN_SESSION_KEY];
const listenWrites = (fx) => fx.writes.filter(
  (entry) => entry.area === "local" && LISTEN_SESSION_KEY in entry.values
);
const activityOf = (fx) => fx.port.posts.filter((m) => m.t === "activity").at(-1)?.activity ?? null;
const clearsOf = (fx) => fx.port.posts.filter((m) => m.t === "activity" && m.activity === null);

test("song change two seconds later keeps the identical stored anchor", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  assert.equal(stored(fx).anchorMs, BASE);
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC });
  assert.equal(Number.isInteger(activityOf(fx).timestamps.start), true, "integer seconds on the wire");

  fx.clock.t = BASE + 2_000;
  sendMusic(worker, musicState({
    title: "Next Song", channel: "Next Artist", mediaId: "bbbbbbbbbbb",
    trackUrl: OTHER, pageUrl: OTHER, position: 0, at: fx.clock.t,
  }), OTHER);
  assert.equal(stored(fx).anchorMs, BASE, "identity change does not re-anchor; exact equality");
  assert.equal(activityOf(fx).timestamps.start, SEC, "the same whole-second stamp goes out");
  assert.equal("end" in activityOf(fx).timestamps, false);
});

test("next, loop and repeat within the grace keep the exact anchor", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  for (const [offset, extra, url] of [
    [1_000, { position: 0 }, WATCH],
    [2_000, { position: 99 }, WATCH],
    [3_000, { mediaId: "bbbbbbbbbbb", trackUrl: OTHER, pageUrl: OTHER, position: 0 }, OTHER],
  ]) {
    fx.clock.t = BASE + offset;
    sendMusic(worker, musicState({ ...extra, at: fx.clock.t }), url);
    assert.equal(stored(fx).anchorMs, BASE, "anchor after " + offset + " ms");
    assert.equal(activityOf(fx).timestamps.start, SEC, "stamp after " + offset + " ms");
  }
});

test("a 3 s gap and an 11 s gap both keep the anchor while the sample is still playing", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());

  fx.clock.t = BASE + 3_000;
  sendMusic(worker, musicState({ position: 13, at: fx.clock.t }));
  assert.equal(stored(fx).anchorMs, BASE, "a 3 s gap is inside the grace");

  const gap = fakeChrome();
  const gapWorker = await workerAt(gap);
  sendMusic(gapWorker, musicState());
  gap.clock.t = BASE + 11_000;
  sendMusic(gapWorker, musicState({ position: 21, at: gap.clock.t }));
  assert.equal(stored(gap).anchorMs, BASE, "an 11 s gap is still continuous play, not a stop");
  assert.equal(activityOf(gap).timestamps.start, SEC, "the clock keeps counting after the gap");
  assert.equal(LISTEN_GRACE_MS, 30_000, "the stop window governs stops, not active samples");
});

/**
 * The watchdog and the content script are the only clocks the worker sees. A
 * content script reports changes, not steady seconds, so a watchdog recompute
 * over a still-playing tab is normal, not a stop. Drive both through the
 * listeners wire() registers at module load: a reset here is the 0:00 the user
 * sees on Discord.
 */
test("continuous play keeps the minimal clock across watchdog gaps and a repeat", async () => {
  const fx = fakeChrome();
  const { listeners } = await wiredAt(fx);
  const publish = (position) => publishMusic(fx, listeners, { position });
  const watchdog = () => fireAlarm(fx, listeners);

  publish(10);
  assert.equal(stored(fx).anchorMs, BASE, "the first play anchors now");
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC });

  fx.clock.t = BASE + 11_000; // a silent gap inside the 30 s stop window, no page message
  watchdog();
  assert.equal(stored(fx).anchorMs, BASE, "a silent watchdog gap does not re-anchor a playing tab");
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC }, "Discord keeps counting from the first play");

  fx.clock.t = BASE + 60_000;
  publish(70); // another live update on the same track
  assert.equal(stored(fx).anchorMs, BASE, "a repeated active update keeps the session anchor");
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC });

  fx.clock.t = BASE + 100_000;
  publish(2); // the same track loops back to the start
  assert.equal(stored(fx).anchorMs, BASE, "repeat does not re-anchor the listening clock");
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC }, "the clock counts through the repeat");
});

/**
 * Boot arms the watchdog and opens the port before loadListenSession runs. An
 * alarm landing in that window must not recompute against a null in-memory
 * session: a restored playing tab would re-anchor to now and overwrite the
 * stored anchor before hydration reads it back as a fresh 0:00.
 */
test("a watchdog alarm during boot hydration cannot re-anchor the stored session", async () => {
  const fx = fakeChrome();
  fx.clock.t = BASE + 5_000;
  const EXPECTED_ANCHOR = BASE;
  fx.state.local[LISTEN_SESSION_KEY] = {
    anchorMs: EXPECTED_ANCHOR, lastSeenMs: fx.clock.t, pausedAtMs: null,
  };
  // A restored Crunchyroll tab survives hydrateTabs as a live playing sample;
  // a recompute while listenSession is still null would re-anchor it.
  fx.state.session[TABS_KEY] = {
    [SOURCE_CRUNCHY]: {
      7: {
        at: BASE,
        entry: {
          tabId: 7,
          pageUrl: "https://www.crunchyroll.com/watch/G6VU774M5/episode",
          updatedAt: BASE,
          rankAt: BASE,
          top: {
            frameId: 0,
            series: "Series", episodeTitle: "Episode",
            seriesUrl: "https://www.crunchyroll.com/series/G6VU774M5",
            seasonNumber: 1, episodeNumber: 2,
            episodeUrl: "https://www.crunchyroll.com/watch/G6VU774M5/episode",
            duration: 120, position: 10, paused: false,
            hasVideo: true, visible: true, signals: [], receivedAt: BASE,
          },
          frames: {},
        },
      },
    },
  };

  const alarmListeners = [];
  fx.api.alarms.onAlarm.addListener = (fn) => alarmListeners.push(fn);

  // Hold boot exactly at the loadListenSession read, after restore() has
  // hydrated tabs but before the stored anchor reaches memory.
  let gateReached = false;
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const read = fx.api.storage.local.get;
  fx.api.storage.local.get = async (keys) => {
    const out = await read(keys);
    if (keys === LISTEN_SESSION_KEY) { gateReached = true; await gate; }
    return out;
  };

  const worker = createWorker({ chrome: fx.api, now: () => fx.clock.t });
  wire(worker, fx.api);
  const starting = worker.start();
  for (let i = 0; i < 50 && !gateReached; i += 1) await Promise.resolve();
  assert.equal(gateReached, true, "boot paused at the listen-session read");

  // The watchdog wakes the worker while hydration is still pending.
  assert.equal(alarmListeners.length, 1, "the alarm listener is registered");
  for (const fn of alarmListeners) fn({ name: ALARM_NAME });

  release();
  await starting;

  assert.equal(stored(fx).anchorMs, EXPECTED_ANCHOR, "the alarm did not re-anchor the stored session");
  const restoredCard = activityOf(fx);
  assert.ok(restoredCard, "the restored Crunchyroll card still publishes");
  assert.equal(restoredCard.details, "Series", "restored identity survives");
  assert.equal(restoredCard.state, "S1E2 - Episode", "restored episode identity survives");
  assert.equal("timestamps" in restoredCard, false, "a restored Crunchyroll card carries no stale bar");
});

/**
 * The owner's Mode 1 contract: a short pause keeps the uptime clock visible,
 * and only thirty continuous seconds without playback hide it and start the
 * next listen at 0:00. The stop is measured from the first paused sample, so
 * repeated paused keepalives cannot postpone it.
 */
test("a pause under 30 s keeps the timer; 30 s without playback clears it", async () => {
  const fx = fakeChrome();
  const { listeners } = await wiredAt(fx);
  publishMusic(fx, listeners, { position: 10 });
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC });

  fx.clock.t = BASE + 5_000;
  publishMusic(fx, listeners, { paused: true, position: 15 });
  assert.equal(stored(fx).pausedAtMs, BASE + 5_000, "the stop window starts at the pause");
  assert.equal(stored(fx).anchorMs, BASE, "the session anchor is kept");
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC }, "a short pause keeps the uptime clock visible");

  fx.clock.t = BASE + 29_000;
  fireAlarm(fx, listeners);
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC }, "still inside the stop window");

  fx.clock.t = BASE + 35_000; // thirty seconds after the pause
  fireAlarm(fx, listeners);
  assert.equal(stored(fx).anchorMs, null, "thirty seconds without playback clear the session");
  assert.equal("timestamps" in activityOf(fx), false, "the timer is hidden after the stop window");

  fx.clock.t = BASE + 36_000;
  publishMusic(fx, listeners, { position: 5 });
  assert.equal(stored(fx).anchorMs, BASE + 36_000, "the next listen starts a fresh 0:00");
  assert.deepEqual(activityOf(fx).timestamps, { start: Math.floor((BASE + 36_000) / 1000) });
  assert.equal(LISTEN_GRACE_MS, 30_000);
});

test("the native host opens while metadata cache hydration is still pending", async () => {
  const fx = fakeChrome();
  let opened = false;
  let releaseTotals = null;
  const totalsGate = new Promise((resolve) => { releaseTotals = resolve; });
  const read = fx.api.storage.local.get;
  fx.api.storage.local.get = async (keys) => {
    const out = await read(keys);
    if (Array.isArray(keys) && keys.includes("trackTotals")) await totalsGate;
    return out;
  };
  const connect = fx.api.runtime.connectNative;
  fx.api.runtime.connectNative = () => { opened = true; return connect(); };

  const worker = createWorker({ chrome: fx.api, now: () => fx.clock.t });
  const starting = worker.start();
  // No timers: drain the few microtasks between the config read and the gate.
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  assert.equal(opened, true, "the Discord host is connected before cache work finishes");
  releaseTotals();
  await starting;

  sendMusic(worker, musicState());
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC }, "the first card still uses the hydrated anchor");
});

test("boot and reconnect keep a live session but never revive a timed-out one", async () => {
  const live = fakeChrome();
  live.clock.t = BASE + 20_000;
  live.state.local[LISTEN_SESSION_KEY] = {
    anchorMs: BASE, lastSeenMs: BASE + 19_000, pausedAtMs: null,
  };
  const liveWorker = await workerAt(live);
  sendMusic(liveWorker, musicState({ position: 19, at: live.clock.t }));
  assert.equal(stored(live).anchorMs, BASE, "a boot inside the 30 s window resumes the clock");
  assert.deepEqual(activityOf(live).timestamps, { start: SEC });

  const stale = fakeChrome();
  stale.clock.t = BASE + 40_000;
  stale.state.local[LISTEN_SESSION_KEY] = {
    anchorMs: BASE, lastSeenMs: BASE, pausedAtMs: null,
  };
  const staleWorker = await workerAt(stale);
  sendMusic(staleWorker, musicState({ position: 40, at: stale.clock.t }));
  assert.equal(stored(stale).anchorMs, BASE + 40_000, "a session past the stop window is not revived on boot");
  assert.deepEqual(activityOf(stale).timestamps, { start: Math.floor((BASE + 40_000) / 1000) });

  const fx = fakeChrome();
  const { listeners } = await wiredAt(fx);
  publishMusic(fx, listeners, { position: 10 });
  publishMusic(fx, listeners, { paused: true, position: 12 });
  assert.deepEqual(activityOf(fx).timestamps, { start: SEC }, "the paused card still shows the session clock");
  fx.clock.t = BASE + 40_000; // past the stop window, with no fresh page message
  for (const fn of listeners.port) fn({ t: "status", state: "connected", transport: "discord-ipc" });
  assert.equal(stored(fx).anchorMs, null, "reconnect evaluates the elapsed stop window");
  assert.equal("timestamps" in activityOf(fx), false, "reconnect does not replay a stale timer");
});

test("a short pause keeps the timer; 30 s later the anchor clears", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());

  fx.clock.t = BASE + 1_000;
  sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  const paused = activityOf(fx);
  assert.equal(paused.details, "Song", "the last known track stays on the card");
  assert.deepEqual(paused.timestamps, { start: SEC }, "the session clock stays visible through a short pause");
  assert.equal(stored(fx).anchorMs, BASE, "the anchor survives inside the stop window");
  assert.equal(stored(fx).pausedAtMs, BASE + 1_000);

  fx.clock.t = BASE + 31_000;
  sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  assert.equal(stored(fx).anchorMs, null, "the grace clears the anchor");
  assert.equal("timestamps" in activityOf(fx), false);

  fx.clock.t = BASE + 12_000;
  sendMusic(worker, musicState({ position: 20, at: fx.clock.t }));
  assert.equal(stored(fx).anchorMs, BASE + 12_000, "the next play starts a fresh anchor");
});

test("a fresh worker resumes the anchor after a silent gap; an idle session re-anchors", async () => {
  const resume = fakeChrome();
  sendMusic(await workerAt(resume), musicState());
  resume.clock.t = BASE + 3_000;
  const resumed = await workerAt(resume); // same storage, no in-memory anchor
  sendMusic(resumed, musicState({ position: 13, at: resume.clock.t }));
  assert.equal(stored(resume).anchorMs, BASE, "suspension inside the grace resumes the stored anchor");

  const idle = fakeChrome();
  sendMusic(await workerAt(idle), musicState());
  idle.clock.t = BASE + IDLE_CLEAR_MS + 1_000;
  const fresh = await workerAt(idle);
  sendMusic(fresh, musicState({ position: 21, at: idle.clock.t }));
  assert.equal(stored(idle).anchorMs, idle.clock.t, "a session left past the idle window re-anchors");
});

test("corrupt or missing stored sessions fall back to now without throwing", async () => {
  for (const junk of ["junk", null, { anchorMs: "x", lastSeenMs: {}, pausedAtMs: [] }]) {
    const fx = fakeChrome();
    fx.state.local[LISTEN_SESSION_KEY] = junk;
    const worker = await workerAt(fx);
    sendMusic(worker, musicState());
    assert.equal(stored(fx).anchorMs, BASE, "fell back to now for " + JSON.stringify(junk));
  }
  const partial = fakeChrome();
  partial.state.local[LISTEN_SESSION_KEY] = { anchorMs: BASE - 5_000 };
  const worker = await workerAt(partial);
  sendMusic(worker, musicState());
  assert.equal(stored(partial).anchorMs, BASE - 5_000, "a missing field does not discard the anchor");
});

test("paused past the stop window but under five minutes keeps the card with no timestamps", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  fx.clock.t = BASE + 31_000;
  sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  assert.equal(stored(fx).anchorMs, null);
  assert.equal(stored(fx).pausedAtMs, BASE, "a late stop is backdated to the stored last-seen stamp");
  assert.equal(activityOf(fx).details, "Song");
  assert.equal("timestamps" in activityOf(fx), false);

  fx.clock.t = BASE + 60_000;
  sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  assert.equal(activityOf(fx).details, "Song", "the paused look remains inside the idle window");
  assert.equal("timestamps" in activityOf(fx), false);
  assert.equal(clearsOf(fx).length, 0, "no clear inside the idle window");
  assert.equal(IDLE_CLEAR_MS, 300_000);
});

test("paused past five minutes posts a clear and the next play re-anchors", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  fx.clock.t = BASE + IDLE_CLEAR_MS + 1_000;
  sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  assert.ok(clearsOf(fx).length >= 1, "the clear call reached the native port");
  assert.equal(activityOf(fx), null, "no paused card after the idle window");
  assert.equal(stored(fx).anchorMs, null);

  fx.clock.t += 1_000;
  sendMusic(worker, musicState({ position: 21, at: fx.clock.t }));
  const anchor = fx.clock.t;
  const start = Math.floor(fx.clock.t / 1000);
  fx.clock.t += 1_000;
  fx.flushTimers();
  assert.equal(stored(fx).anchorMs, anchor, "the next play starts a fresh anchor");
  assert.equal(activityOf(fx).timestamps.start, start);
});

test("paused keepalives do not restart the five-minute idle window", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  for (const offset of [1_000, 11_000, 120_000, 240_000, 299_000]) {
    fx.clock.t = BASE + offset;
    sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  }
  assert.equal(stored(fx).pausedAtMs, BASE + 1_000, "the first pause still owns the window");
  assert.equal(clearsOf(fx).length, 0);
  fx.clock.t = BASE + 301_000;
  sendMusic(worker, musicState({ paused: true, position: 20, at: fx.clock.t }));
  assert.ok(clearsOf(fx).length >= 1, "the clear still fires despite keepalives");
});

test("a worker waking after both windows posts a clear, not an intermediate paused card", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  const beforeWake = fx.port.posts.length;
  fx.clock.t = BASE + IDLE_CLEAR_MS + 1_000;
  const woken = await workerAt(fx);
  sendMusic(woken, musicState({ paused: true, position: 20, at: fx.clock.t }));
  const afterWake = fx.port.posts.slice(beforeWake).filter((m) => m.t === "activity");
  assert.ok(afterWake.some((m) => m.activity === null), "the wake posts a clear");
  assert.equal(afterWake.filter((m) => m.activity !== null).length, 0, "no paused publish on wake");
  assert.equal(stored(fx).anchorMs, null);
});

test("extension reload over local storage resumes the same anchor inside the grace", async () => {
  const fx = fakeChrome();
  sendMusic(await workerAt(fx), musicState());
  assert.equal(stored(fx).anchorMs, BASE, "the first play anchors at BASE");

  fx.clock.t = BASE + 4_000;
  const reloaded = await workerAt(fx); // fresh worker, same local storage
  sendMusic(reloaded, musicState({ position: 14, at: fx.clock.t }));
  fx.clock.t += 1_000;
  fx.flushTimers();
  assert.equal(stored(fx).anchorMs, BASE, "a reload inside the 10 s grace keeps the exact anchor");
  assert.equal(activityOf(fx).timestamps.start, SEC, "the same whole-second stamp goes out");
  assert.equal(stored(fx).lastSeenMs, BASE + 4_000);
});

test("a browser restart with yesterday's local anchor starts a fresh anchor", async () => {
  const fx = fakeChrome();
  const yesterday = BASE - 86_400_000;
  fx.state.local[LISTEN_SESSION_KEY] = {
    anchorMs: yesterday, lastSeenMs: yesterday, pausedAtMs: null,
  };
  fx.clock.t = BASE;
  const worker = await workerAt(fx); // a new browser session over the same disk storage
  sendMusic(worker, musicState());
  fx.clock.t += 3_000;
  fx.flushTimers();
  assert.ok(BASE - yesterday > IDLE_CLEAR_MS, "the stored stamp is older than the idle window");
  assert.equal(stored(fx).anchorMs, BASE, "yesterday's timer is not resurrected");
  assert.equal(stored(fx).lastSeenMs, BASE);

  assert.equal(activityOf(fx).timestamps.start, SEC);
});

test("a page refresh re-samples the same tab without touching the stored anchor", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  sendMusic(worker, musicState());
  assert.equal(stored(fx).anchorMs, BASE);
  const writesBefore = listenWrites(fx).length;

  fx.clock.t = BASE + 2_000;
  sendMusic(worker, musicState({ at: fx.clock.t })); // same tab id and identity
  assert.equal(stored(fx).anchorMs, BASE, "the re-sample keeps the anchor");
  assert.equal(activityOf(fx).timestamps.start, SEC);
  assert.equal(listenWrites(fx).length, writesBefore, "a re-sample inside the interval writes nothing");
});

test("eight samples inside the interval write once; transitions write at once", async () => {
  const fx = fakeChrome();
  const worker = await workerAt(fx);
  for (let i = 0; i < 8; i++) {
    fx.clock.t = BASE + i * 500; // 0..3500 ms: all inside one interval
    sendMusic(worker, musicState({ at: fx.clock.t, position: 10 + i }));
  }
  assert.equal(LISTEN_PERSIST_INTERVAL_MS, 5000);
  assert.equal(listenWrites(fx).length, 1, "play start wrote once; seven more samples did not");
  assert.equal(stored(fx).anchorMs, BASE);
  assert.equal(stored(fx).lastSeenMs, BASE, "the stored stamp stays at the last actual write");

  fx.clock.t = BASE + 5_200;
  sendMusic(worker, musicState({ at: fx.clock.t, position: 30 }));
  assert.equal(listenWrites(fx).length, 2, "a continuing play refreshes once past the interval");
  assert.equal(stored(fx).lastSeenMs, BASE + 5_200);
  assert.equal(stored(fx).anchorMs, BASE, "the refresh does not re-base the anchor");

  fx.clock.t = BASE + 5_400;
  sendMusic(worker, musicState({ paused: true, at: fx.clock.t, position: 30 }));
  assert.equal(listenWrites(fx).length, 3, "pause writes immediately");
  assert.equal(stored(fx).pausedAtMs, BASE + 5_400);

  fx.clock.t = BASE + 5_600;
  sendMusic(worker, musicState({ at: fx.clock.t, position: 30 }));
  assert.equal(listenWrites(fx).length, 4, "resume writes immediately");
  assert.equal(stored(fx).pausedAtMs, null);
  assert.equal(stored(fx).anchorMs, BASE, "resume keeps the same anchor inside the grace");

  fx.clock.t = BASE + 5_600 + IDLE_CLEAR_MS + 1_000;
  sendMusic(worker, musicState({ paused: true, at: fx.clock.t, position: 30 }));
  assert.equal(listenWrites(fx).length, 5, "the anchor clear writes immediately");
  assert.equal(stored(fx).anchorMs, null);
});

test("detailed mode posts a byte-identical pair regardless of the listening session", async () => {
  const fx = fakeChrome();
  fx.state.local[SETTINGS_KEY] = DETAILED_SETTINGS;
  fx.state.local[LISTEN_SESSION_KEY] = {
    anchorMs: BASE - 100_000, lastSeenMs: BASE - 100_000, pausedAtMs: null,
  };
  const worker = await workerAt(fx);
  const detailed = {
    name: "YouTube Music",
    type: 2,
    details: "A Song",
    state: "An Artist",
    status_display_type: 1,
    assets: {
      large_image: "https://lh3.googleusercontent.com/cover",
      large_text: "An Album",
    },
    buttons: [
      { label: "Listen on YouTube Music", url: WATCH },
      { label: "View album", url: "https://music.youtube.com/browse/MPREabc" },
    ],
    timestamps: { start: SEC - 10, end: SEC + 197 },
  };
  const fixture = musicState({
    title: "A Song", channel: "An Artist", album: "An Album",
    artworkUrl: "https://lh3.googleusercontent.com/cover",
    mediaId: "rate-track", duration: 207, position: 10, at: BASE,
  });
  sendMusic(worker, fixture);
  assert.deepEqual(activityOf(fx), detailed, "the fixed detailed payload is exact");
  sendMusic(worker, fixture);
  assert.deepEqual(activityOf(fx), detailed, "a rebuild is byte-identical");

  // Neither a missing anchor nor a freshly persisted minimal anchor may alter
  // one byte of the detailed card: its clock comes from the per-track total.
  for (const anchor of [null, { anchorMs: BASE, lastSeenMs: BASE, pausedAtMs: null }]) {
    const plain = fakeChrome();
    plain.state.local[SETTINGS_KEY] = DETAILED_SETTINGS;
    if (anchor) plain.state.local[LISTEN_SESSION_KEY] = anchor;
    const plainWorker = await workerAt(plain);
    sendMusic(plainWorker, fixture);
    assert.equal(
      JSON.stringify(activityOf(plain)), JSON.stringify(detailed),
      "detailed bytes are identical with anchor " + JSON.stringify(anchor)
    );
  }
});
test("an extension update event leaves the listening anchor and mode setting untouched", async () => {
  const fx = fakeChrome();
  fx.state.local[SETTINGS_KEY] = DETAILED_SETTINGS;
  fx.state.local[LISTEN_SESSION_KEY] = {
    anchorMs: BASE, lastSeenMs: BASE, pausedAtMs: null,
  };
  const worker = createWorker({ chrome: fx.api, now: () => fx.clock.t });
  wire(worker, fx.api);
  await worker.start();
  const afterStart = { ...stored(fx) };
  const keyWrites = () => fx.writes.filter((entry) => entry.area === "local" &&
    (LISTEN_SESSION_KEY in entry.values || SETTINGS_KEY in entry.values)).length;
  const before = keyWrites();
  let updates = 0;
  fx.api.runtime.onInstalled.addListener(() => { updates += 1; });

  // Chrome reports an unpacked reload as onInstalled with reason "update".
  for (const fn of fx.installed) await fn({ reason: "update", previousVersion: "1.2.0" });

  assert.equal(updates, 1, "the update event reached the registered listeners");
  assert.equal(afterStart.anchorMs, BASE, "the started worker owns the anchor");
  assert.deepEqual(stored(fx), afterStart, "an update never rewrites or clears the anchor");
  assert.deepEqual(fx.state.local[SETTINGS_KEY], DETAILED_SETTINGS, "the mode setting survives");
  assert.equal(keyWrites(), before, "no install handler wrote either key");
});

test("chrome event listeners are all registered synchronously at module load", async () => {
  const registrations = [];
  const signal = (name) => ({ addListener(fn) { registrations.push({ name, fn }); } });
  const area = { async get() { return {}; }, async set() {} };
  const port = {
    onMessage: signal("port.onMessage"),
    onDisconnect: signal("port.onDisconnect"),
    postMessage() {}, disconnect() {},
  };
  const fake = {
    runtime: {
      id: "extension-under-test", lastError: undefined,
      connectNative: () => port,
      onMessage: signal("runtime.onMessage"),
      onInstalled: signal("runtime.onInstalled"),
      onStartup: signal("runtime.onStartup"),
    },
    storage: { local: area, session: area, onChanged: signal("storage.onChanged") },
    alarms: { create() {}, get() { return null; }, onAlarm: signal("alarms.onAlarm") },
    tabs: {
      onActivated: signal("tabs.onActivated"),
      onUpdated: signal("tabs.onUpdated"),
      onRemoved: signal("tabs.onRemoved"),
    },
  };
  const previous = globalThis.chrome;
  globalThis.chrome = fake;
  try {
    await import("../background.js?listener-registration-guard");
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
  const events = registrations
    .filter((entry) => !entry.name.startsWith("port."))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(events, [
    "alarms.onAlarm", "runtime.onMessage", "storage.onChanged",
    "tabs.onActivated", "tabs.onRemoved", "tabs.onUpdated",
  ], "every chrome listener is added during the first evaluation, before any await");
  assert.equal(registrations.filter((e) => e.name === "runtime.onInstalled").length, 0,
    "no install handler can reset state on an unpacked reload");
  assert.equal(registrations.filter((e) => e.name === "runtime.onStartup").length, 0);
});
