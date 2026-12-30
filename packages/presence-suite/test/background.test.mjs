import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ALARM_NAME,
  HELLO_FALLBACK_MS,
  PONG_TIMEOUT_MS,
  createWorker,
  isPongOverdue,
  pickBestYoutubeTab,
} from "../background.js";
import { CLOCK_DETAILED, CLOCK_MINIMAL, ENABLED_KEY, HOST_NAME, LISTEN_SESSION_KEY, SETTINGS_KEY, SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC, STATUS_KEY, TABS_KEY, TOTALS_KEY } from "../config.js";

function fakeChrome() {
  const listeners = { message: [], alarm: [], removed: [], changed: [], port: [] };
  const writes = [];
  const state = { local: { [SETTINGS_KEY]: { clock: CLOCK_MINIMAL, listenButton: true, albumButton: true } }, session: {} };
  const alarms = [];
  const connected = [];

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
    onMessage: { addListener(fn) { listeners.port.push(fn); }, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { this.posts.push(message); },
    disconnect() {},
  };

  const api = {
    runtime: {
      id: "extension-under-test",
      lastError: undefined,
      connectNative(name) { connected.push(name); return port; },
      onMessage: { addListener(fn) { listeners.message.push(fn); } },
    },
    storage: {
      local: area("local"),
      session: area("session"),
      onChanged: { addListener(fn) { listeners.changed.push(fn); } },
    },
    alarms: {
      create(name, info) { alarms.push({ name, info }); },
      get(name, callback) { if (typeof callback === "function") callback(null); return null; },
      onAlarm: { addListener(fn) { listeners.alarm.push(fn); } },
    },
    tabs: { onRemoved: { addListener(fn) { listeners.removed.push(fn); } } },
  };

  return { api, writes, alarms, connected, port, listeners, state };
}

test("worker arms the new watchdog and opens the suite host", async () => {
  const chrome = fakeChrome();
  const worker = createWorker({ chrome: chrome.api });
  await worker.start();
  assert.equal(ALARM_NAME, "presence-watchdog");
  assert.deepEqual(chrome.alarms.map((entry) => entry.name), ["presence-watchdog"]);
  assert.deepEqual(chrome.connected, [HOST_NAME]);
  const hello = chrome.port.posts.find((message) => message.t === "hello");
  assert.equal(hello.transport, "ipc");
});

test("one tab id can hold both sources without overwriting either", async () => {
  const chrome = fakeChrome();
  const worker = createWorker({ chrome: chrome.api });
  await worker.start();

  const sender = {
    id: "extension-under-test",
    frameId: 0,
    url: "https://music.youtube.com/watch?v=abc12345678",
    tab: { id: 7, url: "https://music.youtube.com/watch?v=abc12345678" },
  };
  worker.handleMessage(
    {
      t: "presence-state",
      source: SOURCE_YOUTUBE_MUSIC,
      state: {
        title: "Track Name",
        channel: "Artist",
        paused: false,
        position: 10,
        duration: 100,
        pageUrl: "https://music.youtube.com/watch?v=abc12345678",
      },
    },
    sender
  );
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC].details, "Track Name");
  assert.equal(worker.status().activities[SOURCE_CRUNCHY], null);

  const crunchySender = {
    id: "extension-under-test",
    frameId: 0,
    url: "https://www.crunchyroll.com/watch/G6VU774M5/episode",
    tab: { id: 7, url: "https://www.crunchyroll.com/watch/G6VU774M5/episode" },
  };
  worker.handleMessage(
    {
      t: "presence-state",
      source: SOURCE_CRUNCHY,
      state: {
        series: "Series Name",
        episodeTitle: "Episode Name",
        seasonNumber: 1,
        episodeNumber: 2,
        hasVideo: true,
        paused: false,
        duration: 120,
        position: 10,
        visible: true,
      },
    },
    crunchySender
  );

  const snapshot = chrome.writes.filter((write) => write.area === "session" && write.values[TABS_KEY]).at(-1);
  assert.ok(snapshot, "tabs were snapshotted to session storage");
  assert.ok(snapshot.values[TABS_KEY][SOURCE_YOUTUBE_MUSIC]["7"], "youtube tab kept");
  assert.ok(snapshot.values[TABS_KEY][SOURCE_CRUNCHY]["7"], "crunchy tab kept on the same id");
  assert.equal(snapshot.values[TABS_KEY][SOURCE_YOUTUBE_MUSIC]["7"].state.title, "Track Name", "youtube tab state is intact");
  const activities = worker.status().activities;
  const live = [SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC].filter((source) => activities[source] !== null);
  assert.equal(live.length, 1, "exactly one source owns the card");
  assert.equal(activities[SOURCE_CRUNCHY].details, "Series Name", "the newest source owns the card");
});

test("presence-get-status answers with the shared status payload", () => {
  const chrome = fakeChrome();
  const worker = createWorker({ chrome: chrome.api });
  let response = null;
  const consumed = worker.handleMessage({ t: "presence-get-status" }, {}, (value) => { response = value; });
  assert.equal(consumed, false);
  assert.equal(response.bridgeState, "idle");
  assert.deepEqual(Object.keys(response.activities).sort(), [SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC].sort());
  assert.deepEqual(response.enabled, { crunchy: true, "youtube-music": true });
});

test("pure worker helpers keep their contracts", () => {
  assert.equal(isPongOverdue(1000, 0, 1000 + PONG_TIMEOUT_MS), true);
  assert.equal(isPongOverdue(1000, 1000, 1000 + PONG_TIMEOUT_MS), false);
  assert.equal(pickBestYoutubeTab([]), null);
  const best = pickBestYoutubeTab([
    { at: 1, state: { title: "Paused", paused: true } },
    { at: 2, state: { title: "Playing", paused: false } },
  ]);
  assert.equal(best.state.title, "Playing");
});

const BASE = 1_700_000_000_000;
const SEC = Math.floor(BASE / 1000);
const WATCH = "https://music.youtube.com/watch?v=abc12345678";
const OTHER = "https://music.youtube.com/watch?v=bbbbbbbbbbb";

function musicState(extra = {}) {
  return {
    title: "Song", channel: "Artist", mediaId: "abc12345678",
    trackUrl: WATCH, pageUrl: WATCH, albumUrl: "https://music.youtube.com/browse/MPREabc",
    paused: false, duration: 100, position: 10, at: BASE,
    ...extra,
  };
}

function sendMusic(worker, state, url = WATCH) {
  worker.handleMessage(
    { t: "presence-state", source: SOURCE_YOUTUBE_MUSIC, state },
    { id: "extension-under-test", frameId: 0, url, tab: { id: 7, url } }
  );
}

const CRUNCHY_URL = "https://www.crunchyroll.com/watch/G6VU774M5/episode";

function sendCrunchyPlaying(worker) {
  worker.handleMessage(
    {
      t: "presence-state",
      source: SOURCE_CRUNCHY,
      state: {
        series: "Series", episodeTitle: "Episode", seasonNumber: 1, episodeNumber: 2,
        hasVideo: true, paused: false, duration: 120, position: 10, visible: true,
      },
    },
    { id: "extension-under-test", frameId: 0, url: CRUNCHY_URL, tab: { id: 8, url: CRUNCHY_URL } }
  );
}

function fakeTimers(start) {
  let clock = start;
  let nextId = 0;
  const jobs = [];
  return {
    now: () => clock,
    set(value) { clock = value; },
    schedule(fn, ms) {
      const job = { id: ++nextId, fn, at: clock + ms, cancelled: false, fired: false };
      jobs.push(job);
      return job;
    },
    cancel(job) { if (job) job.cancelled = true; },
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

test("two playing sources publish exactly one card, the newest", async () => {
  const chrome = fakeChrome();
  let clock = Date.now();
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  const activities = () => worker.status().activities;
  const live = () => [SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC]
    .filter((source) => activities()[source] !== null);

  sendMusic(worker, musicState({ at: clock }));
  assert.deepEqual(live(), [SOURCE_YOUTUBE_MUSIC]);

  clock += 1_000;
  sendCrunchyPlaying(worker);
  assert.deepEqual(live(), [SOURCE_CRUNCHY], "the newest playing source wins");
  assert.equal(activities()[SOURCE_YOUTUBE_MUSIC], null, "the losing card is cleared");
});

test("a failed post marks the bridge not connected before reconnect", async () => {
  const chrome = fakeChrome();
  const worker = createWorker({ chrome: chrome.api, schedule: () => 1, cancel: () => {} });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", sources: {} });
  assert.equal(worker.status().bridgeState, "connected");
  chrome.port.postMessage = () => { throw new Error("native host disconnected"); };
  worker.handleAlarm({ name: ALARM_NAME });
  const state = worker.status();
  assert.notEqual(state.bridgeState, "connected", "a send failure cannot leave a connected claim");
  assert.equal(state.bridgeState, "waiting");
  assert.equal(state.availability, "unavailable");
});

test("a late YouTube state older than the stored sample is ignored", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  const details = () => worker.status().activities[SOURCE_YOUTUBE_MUSIC]?.details ?? null;

  sendMusic(worker, musicState({ title: "New", at: clock }));
  assert.equal(details(), "New");

  clock += 1_000;
  sendMusic(worker, musicState({ title: "Old", at: clock - 5_000 }));
  assert.equal(details(), "New", "an older sample cannot resurrect the previous track");
  assert.equal(worker.status().activities[SOURCE_CRUNCHY], null);
});

test("minimal clock keeps one anchor across a loop, pause and song change while playback continues", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  const activity = () => worker.status().activities[SOURCE_YOUTUBE_MUSIC];
  const anchorMs = () => chrome.state.local[LISTEN_SESSION_KEY]?.anchorMs;

  sendMusic(worker, musicState());
  assert.deepEqual(activity().timestamps, { start: SEC });
  assert.equal("end" in activity().timestamps, false);
  assert.deepEqual(activity().buttons.map((button) => button.label), ["Listen on YouTube Music", "View album"]);
  assert.equal(anchorMs(), BASE);

  clock += 2_000;
  sendMusic(worker, musicState({ position: 0, at: clock }));
  assert.deepEqual(activity().timestamps, { start: SEC }, "the timer climbs past the loop instead of jumping");
  assert.equal(anchorMs(), BASE, "the stored anchor is byte-identical");

  sendMusic(worker, musicState({ paused: true, position: 20, at: clock }));
  assert.equal(activity().details, "Song", "the paused look keeps the last known track");
  assert.deepEqual(activity().timestamps, { start: SEC }, "a short pause keeps the session timer visible");

  clock += 2_000;
  sendMusic(worker, musicState({ position: 20, at: clock }));
  assert.deepEqual(activity().timestamps, { start: SEC }, "resume keeps the anchor");
  assert.equal(anchorMs(), BASE);

  sendMusic(worker, musicState({
    mediaId: "bbbbbbbbbbb", trackUrl: OTHER, pageUrl: OTHER, position: 0, at: clock,
  }), OTHER);
  assert.deepEqual(activity().timestamps, { start: SEC }, "a new song keeps the same listening session");
  assert.equal(anchorMs(), BASE, "an identity change does not touch the stored anchor");
});

test("stored settings win, corrupt falls back to shipped defaults, and a storage change switches live", async () => {
  const chrome = fakeChrome();
  chrome.state.local[SETTINGS_KEY] = { clock: CLOCK_DETAILED, listenButton: false, albumButton: true };
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  await worker.start();
  sendMusic(worker, musicState());
  const activity = () => worker.status().activities[SOURCE_YOUTUBE_MUSIC];

  assert.deepEqual(activity().timestamps, { start: SEC - 10, end: SEC + 90 }, "the stored detailed mode wins");
  assert.deepEqual(activity().buttons, [
    { label: "View album", url: "https://music.youtube.com/browse/MPREabc" },
  ], "the stored listen-button switch is respected");

  worker.handleStorageChange({ [SETTINGS_KEY]: { newValue: "junk" } }, "local");
  assert.deepEqual(activity().timestamps, { start: SEC - 10, end: SEC + 90 }, "a corrupt record falls back to the detailed-clock default");
  assert.equal(activity().buttons, undefined, "the corrupt record falls back to buttons off");

  worker.handleStorageChange({
    [SETTINGS_KEY]: { newValue: { clock: CLOCK_DETAILED, listenButton: true, albumButton: false } },
  }, "local");
  assert.deepEqual(activity().timestamps, { start: SEC - 10, end: SEC + 90 }, "detailed is restored live");
  assert.deepEqual(activity().buttons.map((button) => button.label), ["Listen on YouTube Music"]);
});

test("detailed mode shows a cached album beside the artist when no artwork exists", async () => {
  const chrome = fakeChrome();
  chrome.state.local[SETTINGS_KEY] = { clock: CLOCK_DETAILED };
  chrome.state.local[TOTALS_KEY] = {
    "youtube-music|abc12345678": { total: 100, at: BASE, plays: 1, album: "Album Name" },
  };
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  await worker.start();
  sendMusic(worker, musicState());
  const activity = worker.status().activities[SOURCE_YOUTUBE_MUSIC];
  assert.equal(activity.state, "Artist - Album Name", "the cached album reaches the worker's card");
  assert.equal("assets" in activity, false, "nothing invents cover art");
  assert.deepEqual(activity.timestamps, { start: SEC - 10, end: SEC + 90 });
});

test("a playing tab with no track identity gets no minimal anchor; a paused tab gets no timestamps in either mode", async () => {
  for (const stored of [null, { [SETTINGS_KEY]: { clock: CLOCK_DETAILED } }]) {
    const chrome = fakeChrome();
    if (stored) Object.assign(chrome.state.local, stored);
    const worker = createWorker({ chrome: chrome.api, now: () => BASE });
    await worker.start();
    const activity = () => worker.status().activities[SOURCE_YOUTUBE_MUSIC];

    sendMusic(worker, musicState({
      mediaId: undefined, trackUrl: undefined, pageUrl: undefined, paused: true,
    }));
    const pausedCard = activity();
    if (stored) {
      assert.equal(pausedCard, null, "detailed mode keeps its paused-is-ineligible rule");
    } else {
      assert.ok(pausedCard, "minimal mode keeps the paused look");
      assert.equal("timestamps" in pausedCard, false, "no timer in either mode while paused");
    }
    sendMusic(worker, musicState({
      mediaId: undefined, trackUrl: undefined, pageUrl: undefined,
    }));
    const card = activity();
    assert.ok(card, "a playing card still publishes");
    if (stored) {
      assert.deepEqual(card.timestamps, { start: SEC - 10, end: SEC + 90 });
    } else {
      assert.equal("timestamps" in card, false, "no stable identity means no invented anchor");
    }
  }
});

test("P0-1 a disabled source with a live tab never republishes on recompute or watchdog", async () => {
  const chrome = fakeChrome();
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  await worker.start();
  sendMusic(worker, musicState({ at: BASE }));
  assert.ok(worker.status().activities[SOURCE_YOUTUBE_MUSIC], "live tab publishes while enabled");

  worker.handleStorageChange(
    { [ENABLED_KEY]: { newValue: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: false } } },
    "local"
  );
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC], null, "disable drops the card at once");

  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC], null, "watchdog does not republish a disabled source");

  sendMusic(worker, musicState({ at: BASE + 1000, title: "Still Playing" }));
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC], null, "a late report from a disabled source publishes nothing");
});

test("P0-2 a state report before hydration does not overwrite the stored listen anchor", async () => {
  const chrome = fakeChrome();
  const anchorMs = BASE - 60_000;
  chrome.state.local[LISTEN_SESSION_KEY] = { anchorMs, lastSeenMs: BASE - 10_000, pausedAtMs: null };
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  const starting = worker.start();
  sendMusic(worker, musicState({ at: BASE }));
  await starting;

  const writes = chrome.writes.filter(
    (write) => write.area === "local" && write.values[LISTEN_SESSION_KEY]
  );
  for (const write of writes) {
    assert.equal(write.values[LISTEN_SESSION_KEY].anchorMs, anchorMs, "stored anchor is never overwritten pre-hydration");
  }
  assert.equal(chrome.state.local[LISTEN_SESSION_KEY].anchorMs, anchorMs);
});

test("P2-1 an IPC hello with no connected ack retries hello over IPC on the watchdog, indefinitely", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  const hellos = () => chrome.port.posts.filter((message) => message.t === "hello");
  assert.equal(hellos().length, 1);
  assert.equal(hellos()[0].transport, "ipc");
  assert.equal(HELLO_FALLBACK_MS, 20000, "hello window beats slow Discord IPC handshake latency");
  assert.equal(PONG_TIMEOUT_MS, 20000);

  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(hellos().length, 2, "the watchdog retries the hello");
  assert.equal(hellos()[1].transport, "ipc", "retry returns to IPC, never sticks on arRPC");
  assert.equal(worker.status().transport, null, "chosen transport waits for host confirmation");
  assert.equal(worker.status().transportPreference, "ipc");

  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(hellos().length, 3, "IPC hello keeps retrying while disconnected");
  assert.equal(hellos()[2].transport, "ipc");
  assert.equal(worker.status().transportPreference, "ipc");
});

test("BLOCK disabling a playing source transmits exactly one null clear", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  sendMusic(worker, musicState({ at: BASE }));
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: { [SOURCE_YOUTUBE_MUSIC]: "connected" } });
  clock += 2_000;
  const activityPosts = () => chrome.port.posts.filter((m) => m.t === "activity");
  assert.ok(activityPosts().some((m) => m.source === SOURCE_YOUTUBE_MUSIC && m.activity !== null), "playing activity reached the wire");
  const clears = () => activityPosts().filter((m) => m.source === SOURCE_YOUTUBE_MUSIC && m.activity === null);
  assert.equal(clears().length, 0);
  clock += 2_000;
  worker.handleStorageChange({ [ENABLED_KEY]: { newValue: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: false } } }, "local");
  assert.equal(clears().length, 1, "disable transmits one null clear for the playing source");
  clock += 31_000;
  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(clears().length, 1, "no duplicate clear on watchdog");
});

test("MAJOR watchdog touches keep a stable Connected status inside the freshness window", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  assert.equal(worker.status().bridgeState, "connected");
  const stored = () => chrome.state.local[STATUS_KEY];
  const stable = (s) => { const { updatedAt, ...rest } = s; return rest; };
  const first = stored();
  assert.ok(first, "connected status persisted");
  assert.equal(first.updatedAt, BASE);
  clock += 30_000;
  worker.handleAlarm({ name: ALARM_NAME });
  const second = stored();
  assert.equal(second.updatedAt, BASE + 30_000, "first watchdog tick refreshes updatedAt");
  assert.deepEqual(stable(second), stable(first), "touch changes no other field");
  assert.ok(clock - second.updatedAt < 90_000, "age stays inside 90 s");
  for (const listener of chrome.listeners.port) listener({ t: "pong" });
  clock += 30_000;
  worker.handleAlarm({ name: ALARM_NAME });
  const third = stored();
  assert.equal(third.updatedAt, BASE + 60_000, "second watchdog tick refreshes updatedAt");
  assert.ok(clock - third.updatedAt < 90_000, "age stays inside 90 s throughout");
  assert.deepEqual(stable(third), stable(first));
});

test("minor1 a port drop clears remembered hostSources", async () => {
  const chrome = fakeChrome();
  const worker = createWorker({ chrome: chrome.api, now: () => BASE, schedule: () => 1, cancel: () => {} });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: { [SOURCE_YOUTUBE_MUSIC]: "connected", [SOURCE_CRUNCHY]: "waiting" } });
  assert.equal(worker.status().hostSources[SOURCE_YOUTUBE_MUSIC], "connected");
  chrome.port.postMessage = () => { throw new Error("native host disconnected"); };
  worker.handleAlarm({ name: ALARM_NAME });
  assert.deepEqual(worker.status().hostSources, {}, "dead host claims are dropped on port drop");
});

test("minor2 retry waits for host confirmation and accepts a late IPC ack", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  const hellos = () => chrome.port.posts.filter((m) => m.t === "hello");
  assert.equal(hellos().at(-1).transport, "ipc");
  assert.equal(worker.status().transportPreference, "ipc");
  assert.equal(worker.status().transport, null, "transport is not chosen before host ack");
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  assert.equal(worker.status().bridgeState, "connected", "late IPC ack after a retry is accepted");
  assert.equal(worker.status().transport, "discord-ipc", "host ack over IPC chooses the transport");
});

test("minor2 IPC progress since the hello blocks the hello retry", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: { [SOURCE_YOUTUBE_MUSIC]: "waiting" } });
  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  const hellos = chrome.port.posts.filter((m) => m.t === "hello");
  assert.equal(hellos.length, 1, "no retry hello while IPC is progressing");
  assert.equal(worker.status().transportPreference, "ipc");
});

test("minor2 timer plus watchdog cannot double-send the retry hello", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const timers = [];
  const worker = createWorker({
    chrome: chrome.api,
    now: () => clock,
    schedule: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    cancel: () => {},
  });
  await worker.start();
  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  for (const t of timers.filter((x) => x.ms === HELLO_FALLBACK_MS)) t.fn();
  worker.handleAlarm({ name: ALARM_NAME });
  const ipcHellos = chrome.port.posts.filter((m) => m.t === "hello" && m.transport === "ipc");
  assert.equal(ipcHellos.length, 2, "exactly one retry hello is sent");
});

test("minor3 a connected status before hydration sends no activity", async () => {
  const chrome = fakeChrome();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const origGet = chrome.api.storage.session.get;
  chrome.api.storage.session.get = async (...args) => { await gate; return origGet(...args); };
  const worker = createWorker({ chrome: chrome.api, now: () => BASE });
  const starting = worker.start();
  for (let i = 0; i < 50 && chrome.listeners.port.length === 0; i += 1) await new Promise((r) => setImmediate(r));
  assert.ok(chrome.listeners.port.length > 0, "port opened before hydration completes");
  sendMusic(worker, musicState({ at: BASE }));
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  assert.equal(chrome.port.posts.filter((m) => m.t === "activity").length, 0, "no push before hydration");
  release();
  await starting;
});

test("minor4 disabling the winner immediately promotes the other enabled source", async () => {
  const chrome = fakeChrome();
  let clock = Date.now();
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  sendMusic(worker, musicState({ at: clock }));
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC]?.details, "Song");
  clock += 1_000;
  sendCrunchyPlaying(worker);
  assert.equal(worker.status().activities[SOURCE_CRUNCHY]?.details, "Series", "crunchy owns the card as newest");
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC], null);
  worker.handleStorageChange({ [ENABLED_KEY]: { newValue: { [SOURCE_CRUNCHY]: false, [SOURCE_YOUTUBE_MUSIC]: true } } }, "local");
  assert.equal(worker.status().activities[SOURCE_CRUNCHY], null, "disabled winner is cleared");
  assert.equal(worker.status().activities[SOURCE_YOUTUBE_MUSIC]?.details, "Song", "other enabled source is promoted at once");
});

test("BLOCK-1 queued null survives disable and is transmitted exactly once", async () => {
  const chrome = fakeChrome();
  chrome.state.local[SETTINGS_KEY] = { clock: CLOCK_DETAILED, listenButton: false, albumButton: false };
  const timers = fakeTimers(BASE);
  const worker = createWorker({ chrome: chrome.api, now: timers.now, schedule: timers.schedule, cancel: timers.cancel });
  await worker.start();
  timers.set(BASE + 1000);
  sendMusic(worker, musicState({ at: timers.now() }));
  const ytNulls = () => chrome.port.posts.filter((m) => m.t === "activity" && m.source === SOURCE_YOUTUBE_MUSIC && m.activity === null).length;
  assert.equal(chrome.port.posts.filter((m) => m.t === "activity" && m.source === SOURCE_YOUTUBE_MUSIC && m.activity !== null).length, 1, "card emitted");
  timers.set(BASE + 1100);
  sendMusic(worker, musicState({ at: timers.now(), paused: true, position: 100 }));
  assert.equal(ytNulls(), 0, "null clear queued in limiter, not emitted");
  timers.set(BASE + 1200);
  worker.handleStorageChange({ [ENABLED_KEY]: { newValue: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: false } } }, "local");
  timers.advance(BASE + 10000);
  assert.equal(ytNulls(), 1, "queued null transmitted exactly once after disable");
  timers.advance(BASE + 20000);
  assert.equal(ytNulls(), 1, "no duplicate null after the limiter window passes");
});

test("MAJOR-1 queued card for other source survives disable of a different source", async () => {
  const chrome = fakeChrome();
  const T0 = Date.now();
  const timers = fakeTimers(T0);
  const worker = createWorker({ chrome: chrome.api, now: timers.now, schedule: timers.schedule, cancel: timers.cancel });
  await worker.start();
  timers.set(T0 + 1000);
  sendMusic(worker, musicState({ at: timers.now() }));
  assert.equal(chrome.port.posts.filter((m) => m.t === "activity" && m.source === SOURCE_YOUTUBE_MUSIC && m.activity !== null).length, 1, "youtube card emitted");
  timers.set(T0 + 1100);
  sendCrunchyPlaying(worker);
  const crunchyCards = () => chrome.port.posts.filter((m) => m.t === "activity" && m.source === SOURCE_CRUNCHY && m.activity !== null).length;
  assert.equal(crunchyCards(), 0, "crunchy card queued behind the limiter gap");
  assert.equal(worker.status().activities[SOURCE_CRUNCHY]?.details, "Series", "crunchy is the desired card");
  timers.set(T0 + 1100);
  worker.handleStorageChange({ [ENABLED_KEY]: { newValue: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: false } } }, "local");
  assert.equal(crunchyCards(), 0, "crunchy card still queued at disable");
  timers.advance(T0 + 5000);
  assert.equal(crunchyCards(), 1, "queued crunchy card emitted without a new report");
});

test("MAJOR-3 connecting-only host statuses still engage the IPC hello retry", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connecting", transport: "discord-ipc", sources: { [SOURCE_YOUTUBE_MUSIC]: "waiting" } });
  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  const hellos = chrome.port.posts.filter((m) => m.t === "hello");
  assert.equal(hellos.length, 2, "connecting statuses do not gate the retry");
  assert.equal(hellos[1].transport, "ipc");
  assert.equal(worker.status().transportPreference, "ipc");
});

test("minor2 a changed persist stamps now and an unchanged report writes nothing", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  const statusWrites = () => chrome.writes.filter((write) => write.values[STATUS_KEY] !== undefined).length;
  assert.equal(chrome.state.local[STATUS_KEY].updatedAt, BASE);
  clock += 2000;
  sendMusic(worker, musicState({ at: BASE }));
  assert.equal(chrome.state.local[STATUS_KEY].updatedAt, BASE + 2000, "a changed write stamps now, never a clamped stamp");
  const writesAfterFirst = statusWrites();
  clock += 2000;
  sendMusic(worker, musicState({ at: BASE }));
  assert.equal(statusWrites(), writesAfterFirst, "an unchanged content report writes no status at all");
  clock += 30_000;
  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(chrome.state.local[STATUS_KEY].updatedAt, BASE + 34_000, "watchdog touch advances updatedAt to now");
});

test("minor transport-less ok ack and status echo do not set chosenTransport", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  clock += HELLO_FALLBACK_MS + 1000;
  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(chrome.port.posts.filter((m) => m.t === "hello").at(-1).transport, "ipc");
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connecting", transport: "discord-ipc", sources: {} });
  assert.equal(worker.status().transport, null, "a connecting status echo does not choose a transport");
  for (const listener of chrome.listeners.port) listener({ t: "ack", ok: true, source: SOURCE_YOUTUBE_MUSIC, id: "a1" });
  assert.equal(worker.status().transport, null, "a transport-less ok ack does not choose a transport");
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  assert.equal(worker.status().transport, "discord-ipc", "a matched connected ack chooses the transport");
});

test("minor reconnect firstClear emits exactly one null per source", async () => {
  const chrome = fakeChrome();
  const timers = fakeTimers(BASE);
  const worker = createWorker({ chrome: chrome.api, now: timers.now, schedule: timers.schedule, cancel: timers.cancel });
  await worker.start();
  sendMusic(worker, musicState({ at: BASE }));
  timers.set(BASE + 2000);
  sendMusic(worker, musicState({ at: timers.now(), paused: true, position: 100 }));
  timers.set(BASE + 301500);
  sendMusic(worker, musicState({ at: timers.now(), title: "Song2", paused: true, position: 100 }));
  const nullsFor = (source) => chrome.port.posts.filter((m) => m.t === "activity" && m.source === source && m.activity === null).length;
  const beforeYt = nullsFor(SOURCE_YOUTUBE_MUSIC);
  const beforeCrunchy = nullsFor(SOURCE_CRUNCHY);
  assert.equal(beforeYt, 0, "no clear before the idle window");
  timers.set(BASE + 302000);
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  timers.advance(BASE + 303000);
  timers.advance(BASE + 305000);
  timers.advance(BASE + 310000);
  timers.advance(BASE + 312000);
  assert.equal(nullsFor(SOURCE_YOUTUBE_MUSIC) - beforeYt, 1, "exactly one youtube-music null for the clear episode");
  assert.equal(nullsFor(SOURCE_CRUNCHY) - beforeCrunchy, 1, "exactly one crunchy null for the clear episode");
});
test("minor reconnect firstClear with open limiter gap emits exactly one null", async () => {
  const chrome = fakeChrome();
  const timers = fakeTimers(BASE);
  const worker = createWorker({ chrome: chrome.api, now: timers.now, schedule: timers.schedule, cancel: timers.cancel });
  await worker.start();
  sendMusic(worker, musicState({ at: BASE }));
  timers.set(BASE + 2000);
  sendMusic(worker, musicState({ at: timers.now(), paused: true, position: 100 }));
  const nullsFor = (source) => chrome.port.posts.filter((m) => m.t === "activity" && m.source === source && m.activity === null).length;
  assert.equal(nullsFor(SOURCE_YOUTUBE_MUSIC), 0, "no clear before the idle window");
  timers.set(BASE + 302000);
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  timers.advance(BASE + 310000);
  timers.advance(BASE + 312000);
  timers.advance(BASE + 320000);
  assert.equal(nullsFor(SOURCE_YOUTUBE_MUSIC), 1, "exactly one youtube-music null with an open gap");
  assert.equal(nullsFor(SOURCE_CRUNCHY), 1, "exactly one crunchy null with an open gap");
});

test("MAJOR1 new-port replay emits current card on watchdog after port drop", async () => {
  const ports = [];
  const state = {
    local: { [SETTINGS_KEY]: { clock: CLOCK_MINIMAL, listenButton: true, albumButton: true } },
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
  const api = {
    runtime: {
      id: "extension-under-test",
      lastError: undefined,
      connectNative() {
        const port = {
          posts: [],
          _disconnect: [],
          onMessage: { addListener() {}, removeListener() {} },
          onDisconnect: {
            addListener(fn) { port._disconnect.push(fn); },
            removeListener() {},
          },
          postMessage(message) { this.posts.push(message); },
          disconnect() {},
        };
        ports.push(port);
        return port;
      },
      onMessage: { addListener() {} },
    },
    storage: { local: area("local"), session: area("session"), onChanged: { addListener() {} } },
    alarms: {
      create() {},
      get(name, callback) { if (typeof callback === "function") callback(null); return null; },
      onAlarm: { addListener() {} },
    },
    tabs: { onRemoved: { addListener() {} } },
  };
  const timers = fakeTimers(BASE);
  const worker = createWorker({ chrome: api, now: timers.now, schedule: timers.schedule, cancel: timers.cancel });
  await worker.start();
  assert.equal(ports.length, 1, "port A opened at start");
  timers.set(BASE + 1000);
  sendMusic(worker, musicState({ at: BASE + 1000 }));
  const cardsOn = (port) => port.posts.filter(
    (m) => m.t === "activity" && m.source === SOURCE_YOUTUBE_MUSIC && m.activity !== null
  );
  assert.equal(cardsOn(ports[0]).length, 1, "card sent on port A");

  for (const fn of [...ports[0]._disconnect]) fn();
  timers.advance(BASE + 2000);
  assert.equal(ports.length, 2, "new port B created after drop");

  timers.set(BASE + 30000);
  worker.handleAlarm({ name: ALARM_NAME });
  timers.advance(BASE + 31000);
  assert.equal(cardsOn(ports[1]).length, 1, "watchdog re-emits current card on new port");
  assert.equal(cardsOn(ports[1]).at(-1).activity.details, "Song");
});

test("minor2 backward clock jump writes now instead of a future stamp", async () => {
  const chrome = fakeChrome();
  let clock = BASE;
  const worker = createWorker({ chrome: chrome.api, now: () => clock });
  await worker.start();
  for (const listener of chrome.listeners.port) listener({ t: "status", state: "connected", transport: "discord-ipc", sources: {} });
  assert.equal(chrome.state.local[STATUS_KEY].updatedAt, BASE);
  clock += 60_000;
  worker.handleAlarm({ name: ALARM_NAME });
  assert.equal(chrome.state.local[STATUS_KEY].updatedAt, BASE + 60_000, "watchdog touch advances the stamp");
  clock = BASE;
  sendMusic(worker, musicState({ title: "Back", at: BASE }));
  assert.equal(
    chrome.state.local[STATUS_KEY].updatedAt,
    BASE,
    "a changed persist after a backward jump stamps now, not the future last stamp"
  );
});
