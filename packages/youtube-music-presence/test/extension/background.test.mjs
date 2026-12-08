import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CLIENT_ID } from "../../config.js";
import {
  ALARM_NAME,
  BACKOFF_MIN_MS,
  MAX_UPDATES,
  MIN_GAP_MS,
  RATE_INTERVAL_MS,
  SESSION_TABS_KEY,
  SOURCES,
  TAB_TTL_MS,
  UPDATE_WINDOW_MS,
  createCoalescingLimiter,
  createWorker,
  pickBestTab,
  rateBiasMs,
  sampleAt,
  wire,
} from "../../background.js";
import { PONG_STALE_MS, STATUS_KEY } from "../../bridge-status.js";

const BASE = 1_700_000_000_000;


function signal() {
  const handlers = new Set();
  return {
    addListener(fn) {
      handlers.add(fn);
    },
    removeListener(fn) {
      handlers.delete(fn);
    },
    fire(...args) {
      for (const fn of [...handlers]) fn(...args);
    },
    get size() {
      return handlers.size;
    },
    snapshot() {
      return [...handlers];
    },
  };
}

function makePort(name) {
  const onMessage = signal();
  const onDisconnect = signal();
  const sent = [];
  return {
    name,
    sent,
    onMessage,
    onDisconnect,
    disconnected: false,
    postMessage(message) {
      sent.push(message);
    },
    disconnect() {
      this.disconnected = true;
    },
  };
}

function fakeChrome({
  enabled,
  status,
  session: initialSession = {},
  localReadFails = false,
} = {}) {
  const runtime = { id: "ext-test-id", onMessage: signal(), onInstalled: signal(), lastError: null };
  const ports = [];
  runtime.connectNative = (name) => {
    const port = makePort(name);
    ports.push(port);
    return port;
  };
  const store = {};
  if (enabled !== undefined) store.enabled = enabled;
  for (const key of ["clientId", "transport", "youtubeEnabled", "youtubeMusicEnabled"]) {
    if (arguments[0] && arguments[0][key] !== undefined) store[key] = arguments[0][key];
  }
  if (status !== undefined) store[STATUS_KEY] = status;
  const writes = [];
  const sessionStore = { ...initialSession };
  const storage = {
    local: {
      get: async () => {
        if (localReadFails) throw new Error("storage unavailable");
        return { ...store };
      },
      set: async (values) => writes.push(values),
    },
    session: {
      get: async () => ({ ...sessionStore }),
      set: async (values) => {
        Object.assign(sessionStore, values);
        writes.push(values);
      },
    },
    onChanged: signal(),
  };
  const alarms = { create: () => {}, get: () => undefined, onAlarm: signal() };
  const tabs = { onRemoved: signal(), onUpdated: signal() };
  return { runtime, storage, alarms, tabs, ports, writes, store, sessionStore };
}

function fakeClock(start = BASE) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    schedule(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    cancel(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
    get pending() {
      return timers.size;
    },
  };
}

async function boot({ enabled, status, session, localReadFails, ...stored } = {}) {
  const chrome = fakeChrome({ enabled, status, session, localReadFails, ...stored });
  const clock = fakeClock();
  const worker = createWorker({
    chrome,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  wire(worker, chrome);
  await worker.start();
  return { chrome, clock, worker, port: chrome.ports[0] };
}

const sender = (tabId, url, frameId = 0) => ({
  id: "ext-test-id",
  tab: { id: tabId, url },
  frameId,
  url,
});

function sendState(chrome, tabId, state, frameId = 0) {
  chrome.runtime.onMessage.fire(
    { t: "ytmp-state", source: "youtube-music", state },
    sender(tabId, state.pageUrl, frameId),
    () => {}
  );
}

function sendGone(chrome, tabId, scope = "tab") {
  chrome.runtime.onMessage.fire(
    { t: "ytmp-gone", source: "youtube-music", scope },
    sender(tabId, "https://music.youtube.com/"),
    () => {}
  );
}

function connect(port) {
  port.onMessage.fire({ t: "status", state: "connected", transport: "discord-ipc" });
}

const activities = (port) => port.sent.filter((message) => message.t === "activity");
/** A clear is not a publish: only non-null activities put a card on screen. */
const presence = (port) => activities(port).filter((frame) => frame.activity !== null);

function musicState(overrides = {}) {
  return {
    title: "A Song",
    channel: "An Artist",
    album: "An Album",
    artworkUrl: "https://lh3.googleusercontent.com/cover",
    pageUrl: "https://music.youtube.com/watch?v=song123",
    mediaId: "song123",
    duration: 200,
    position: 1,
    paused: false,
    playbackRate: 1,
    visible: true,
    ...overrides,
  };
}

function makeLimiter(clock, options = {}) {
  const sent = [];
  const limiter = createCoalescingLimiter({
    send: (payload) => sent.push(payload),
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    ...options,
  });
  return { limiter, sent };
}


test("the limiter sends the first payload at once and holds the next for the gap", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  limiter.push({ details: "one" });
  assert.deepEqual(sent, [{ details: "one" }]);

  clock.advance(100);
  limiter.push({ details: "two" });
  assert.equal(sent.length, 1, "inside the 1.5 s gap nothing goes out");
  assert.equal(limiter.hasPending, true);

  clock.advance(MIN_GAP_MS - 100 - 1);
  assert.equal(sent.length, 1, "one millisecond early");
  clock.advance(1);
  assert.deepEqual(sent.map((payload) => payload.details), ["one", "two"]);
});

test("a newer payload replaces the deferred one: only the newest is sent", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  limiter.push({ details: "one" });
  clock.advance(100);
  limiter.push({ details: "two" });
  clock.advance(100);
  limiter.push({ details: "three" });
  clock.advance(MIN_GAP_MS);

  assert.deepEqual(sent.map((payload) => payload.details), ["one", "three"]);
  assert.equal(limiter.hasPending, false);
});

test("an urgent push skips the pacing floor but not the 1s hard gap", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  limiter.push({ details: "one" });
  clock.advance(100);
  limiter.push({ details: "deferred" });
  clock.advance(100);
  limiter.push({ details: "new track" }, { urgent: true });

  assert.deepEqual(
    sent.map((payload) => payload.details),
    ["one"],
    "a new track cannot publish twice in the same second"
  );
  assert.equal(limiter.pending.details, "new track", "the newest payload replaces the deferred one");

  clock.advance(800);
  assert.deepEqual(sent.map((payload) => payload.details), ["one", "new track"]);
  clock.advance(MIN_GAP_MS * 2);
  assert.equal(sent.length, 2, "the replaced payload never fires later");
});

test("cancelPending drops the deferred payload and keeps the send window", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  limiter.push({ details: "one" });
  clock.advance(100);
  limiter.push({ details: "two" });
  assert.equal(limiter.hasPending, true);

  limiter.cancelPending();
  assert.equal(limiter.hasPending, false);
  assert.equal(limiter.pending, null);
  assert.equal(clock.pending, 0, "the timer is gone too");

  clock.advance(MIN_GAP_MS - 100 - 1);
  assert.deepEqual(
    sent.map((payload) => payload.details),
    ["one"],
    "the dropped payload never fires"
  );

  limiter.push({ details: "three" });
  assert.equal(sent.length, 1, "the cancelled payload did not move the window");
  clock.advance(1);
  assert.deepEqual(sent.map((payload) => payload.details), ["one", "three"]);
});

test("after the window ceiling a ninth push waits for the window to open", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  for (let i = 1; i <= MAX_UPDATES; i += 1) {
    limiter.push({ details: `send ${i}` }, { urgent: true });
    if (i < MAX_UPDATES) clock.advance(1000);
  }
  assert.equal(sent.length, MAX_UPDATES);

  limiter.push({ details: "sixth" }, { urgent: true });
  assert.equal(sent.length, MAX_UPDATES, "the ceiling binds even for an urgent push");

  clock.advance(UPDATE_WINDOW_MS - 4000 - 1);
  assert.equal(sent.length, MAX_UPDATES);
  clock.advance(1);
  assert.equal(sent.length, MAX_UPDATES + 1);
  assert.equal(sent.at(-1).details, "sixth");
});

test("a forced push bypasses both the gap and the window", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  for (let i = 1; i <= MAX_UPDATES; i += 1) {
    limiter.push({ details: `send ${i}` }, { urgent: true });
    if (i < MAX_UPDATES) clock.advance(1000);
  }
  clock.advance(10);
  limiter.push({ details: "clear" }, { force: true });

  assert.equal(sent.length, MAX_UPDATES, "a forced clear is counted, not bypassed");
  clock.advance(UPDATE_WINDOW_MS);
  assert.equal(sent.at(-1).details, "clear");

  clock.advance(10);
  limiter.push({ details: "after" });
  assert.equal(sent.length, MAX_UPDATES + 1, "an ordinary push still waits for the gap");
});

test("music is the only source", () => {
  assert.deepEqual([...SOURCES], ["youtube-music"]);
});

test("boot opens one native port with the built-in application id and desktop IPC", async () => {
  const { chrome, port } = await boot();
  assert.equal(chrome.ports.length, 1);
  assert.equal(port.name, "com.nathwn12.youtube_music_presence");
  assert.deepEqual(port.sent[0], {
    t: "hello",
    clientId: DEFAULT_CLIENT_ID,
    version: 1,
    transport: "ipc",
  });
});

test("a storage read failure and an early report still put desktop IPC in the first hello", async () => {
  const chrome = fakeChrome({ localReadFails: true });
  const clock = fakeClock();
  const worker = createWorker({
    chrome,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  wire(worker, chrome);

  const starting = worker.start();
  chrome.runtime.onMessage.fire(
    { t: "ytmp-state", source: "youtube-music", state: musicState() },
    sender(1, musicState().pageUrl),
    () => {}
  );
  await starting;

  assert.equal(chrome.ports.length, 1);
  assert.deepEqual(chrome.ports[0].sent[0], {
    t: "hello",
    clientId: DEFAULT_CLIENT_ID,
    version: 1,
    transport: "ipc",
  });
  assert.equal(worker.status().transportPreference, "ipc");
});

test("stored transport, site flags and client id are ignored: hello stays Music-only IPC", async () => {
  const { chrome, worker } = await boot({
    transport: "arrpc",
    clientId: "1234567890123456789",
    youtubeEnabled: false,
    youtubeMusicEnabled: true,
  });
  assert.equal(chrome.ports[0].sent[0].transport, "ipc");
  assert.equal(chrome.ports[0].sent[0].clientId, DEFAULT_CLIENT_ID);
  assert.equal(worker.status().transportPreference, "ipc");

  chrome.storage.onChanged.fire({ transport: { newValue: "arrpc" } }, "local");
  assert.equal(chrome.ports.length, 1, "a stored transport change never reconnects");
});

test("one Music tab produces one LISTENING activity with the artist line and display type 1", async () => {
  const { chrome, port } = await boot();
  connect(port);
  sendState(chrome, 2, musicState());

  const frames = activities(port);
  assert.equal(frames.length, 1);
  const music = frames[0];
  assert.equal(music.source, "youtube-music");
  assert.equal(music.activity.type, 2);
  assert.equal(music.activity.name, "YouTube Music");
  assert.equal(music.activity.details, "A Song");
  assert.equal(music.activity.state, "An Artist");
  assert.equal(music.activity.status_display_type, 1);
  assert.ok(typeof music.id === "string");
});

test("a report for another source is ignored and never published", async () => {
  const { chrome, port } = await boot();
  connect(port);
  chrome.runtime.onMessage.fire(
    {
      t: "ytmp-state",
      source: "youtube",
      state: { ...musicState(), pageUrl: "https://www.youtube.com/watch?v=aqz-KE-bpKQ" },
    },
    sender(1, "https://www.youtube.com/watch?v=aqz-KE-bpKQ"),
    () => {}
  );
  assert.equal(activities(port).length, 0);
});

test("a playing candidate wins over any paused tab", async () => {
  const { chrome, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ title: "Paused One", paused: true }));
  sendState(chrome, 2, musicState({ title: "Paused Two", paused: true }));
  sendState(chrome, 3, musicState({ title: "Playing Song", paused: false }));
  sendState(chrome, 4, musicState({ title: "Paused Three", paused: true }));

  assert.equal(presence(port).length, 1, "only the playing tab publishes a card");
  assert.equal(presence(port)[0].activity.details, "Playing Song");
  assert.ok(presence(port)[0].activity.timestamps, "the winner is a playing card");
});

test("rapid skips publish at most eight times per 20 s, newest wins", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);

  for (let position = 1; position <= 10; position += 1) {
    clock.advance(1000);
    sendState(chrome, position, musicState({ title: `Song ${position}`, position }));
  }
  const immediate = activities(port);
  assert.equal(immediate.length, MAX_UPDATES, "a new track is urgent, but the ceiling holds");
  assert.equal(immediate.at(-1).activity.details, `Song ${MAX_UPDATES}`);

  clock.advance(10000);
  assert.equal(activities(port).length, MAX_UPDATES, "the window has not elapsed yet");

  clock.advance(1001);
  const flushed = activities(port);
  assert.equal(flushed.length, MAX_UPDATES + 1, "one deferred send after the window, newest wins");
  assert.equal(flushed.at(-1).activity.details, "Song 10");
  assert.equal(flushed.at(-1).activity.status_display_type, 1);
});

test("at 1.5x the outgoing start re-anchors on the player event", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(500);
  sendState(chrome, 1, musicState({ playbackRate: 1.5, position: 10, duration: 200 }));

  const sample = BASE + 500;
  assert.equal(rateBiasMs({ playbackRate: 1.5 }), -625, "half of 2500 ms, negated for a faster rate");
  const frame = activities(port).at(-1);
  const unbiased = Math.floor(sample / 1000) - 10;
  assert.equal(frame.activity.timestamps.start, unbiased, "the builder strips the worker's bias");
  assert.equal(frame.activity.timestamps.end, unbiased + 137, "the end covers the wall time left at 1.50x");
});

test("at 1x the anchor carries no bias", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(500);
  sendState(chrome, 1, musicState({ playbackRate: 1, position: 10, duration: 200 }));

  const sample = BASE + 500;
  assert.equal(rateBiasMs({ playbackRate: 1 }), 0);
  assert.equal(rateBiasMs({}), 0);
  assert.equal(rateBiasMs({ playbackRate: null }), 0);
  assert.equal(
    activities(port).at(-1).activity.timestamps.start,
    Math.floor(sample / 1000) - 10,
    "rate 1 keeps the sample instant exactly"
  );
});

test("at 0.75x the outgoing start re-anchors on the player event", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(800);
  sendState(chrome, 1, musicState({ playbackRate: 0.75, position: 10, duration: 200 }));

  const sample = BASE + 800;
  assert.equal(rateBiasMs({ playbackRate: 0.75 }), 312.5, "a slower rate biases forward");
  const unbiased = Math.floor(sample / 1000) - 10;
  const frame = activities(port).at(-1);
  assert.equal(frame.activity.timestamps.start, unbiased, "the builder strips the worker's bias");
});

test("at 1x the worker's whole outgoing frame is byte-identical", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(123);
  sendState(chrome, 1, musicState({ position: 10, duration: 200, playbackRate: 1 }));
  assert.deepEqual(activities(port).at(-1).activity, {
    name: "YouTube Music",
    type: 2,
    details: "A Song",
    state: "An Artist",
    status_display_type: 1,
    assets: {
      large_image: "https://lh3.googleusercontent.com/cover",
      large_text: "An Album",
    },
    timestamps: {
      start: Math.floor((BASE + 123) / 1000) - 10,
      end: Math.floor((BASE + 123) / 1000) - 10 + 200,
    },
  });
});

test("at a non-1x rate the end keeps the real duration and the start stays biased", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(123);
  sendState(chrome, 1, musicState({ position: 10, duration: 200, playbackRate: 0.7 }));
  const start = Math.floor((BASE + 123 + 375) / 1000) - 10;
  const frame = activities(port).at(-1).activity;
  assert.equal(frame.timestamps.start, start, "elapsed stays biased toward the truth");
  assert.equal(frame.timestamps.end, start + 282, "the end covers the wall time left at 0.70x");
});

test("the end tracks the real track end at 0.70x, 1x and 1.30x", async () => {
  for (const [rate, span] of [[0.7, 292], [1, 207], [1.3, 162]]) {
    const { chrome, clock, port } = await boot();
    connect(port);
    clock.advance(123);
    sendState(chrome, 1, musicState({ duration: 207, position: 10, playbackRate: rate }));
    const { start, end } = activities(port).at(-1).activity.timestamps;
    assert.equal(end - start, span, `the wall span must match the track end at ${rate}x`);
  }
});

test("elapsed and the remaining wall span follow playback at 0.70x, 1x and 1.30x", async () => {
  for (const [rate, span] of [[0.7, 290], [1, 207], [1.3, 163]]) {
    const { chrome, clock, port } = await boot();
    connect(port);
    clock.advance(123);
    sendState(chrome, 1, musicState({ duration: 207, position: 10, playbackRate: rate }));
    const wallGap = 4000;
    const position = 10 + (wallGap / 1000) * rate;
    clock.advance(wallGap);
    sendState(chrome, 1, musicState({ duration: 207, position, playbackRate: rate }));

    const sample = BASE + 123 + wallGap;
    const { start, end } = activities(port).at(-1).activity.timestamps;
    assert.equal(end - start, span, `the wall span follows playback at ${rate}x`);
    assert.equal(
      Math.floor(sample / 1000) - start,
      Math.floor(position),
      `elapsed tracks the real position at ${rate}x`
    );
  }
});

test("a seek re-anchors elapsed at non-1x and follows the remaining wall span", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(123);
  sendState(chrome, 1, musicState({ duration: 207, position: 10, playbackRate: 1.3 }));
  const before = activities(port).at(-1).activity.timestamps;
  assert.equal(before.end - before.start, 162);

  clock.advance(2600);
  sendState(chrome, 1, musicState({ duration: 207, position: 150, playbackRate: 1.3 }));
  const after = activities(port).at(-1).activity.timestamps;
  assert.equal(after.end - after.start, 194, "a seek keeps the remaining wall span");
  const sample = BASE + 123 + 2600;
  assert.equal(Math.floor((sample - 375) / 1000) - after.start, 150, "elapsed jumps to the seeked position");
  assert.ok(after.start < before.start, "a forward seek moves start earlier");
  assert.ok(after.start <= Math.floor((sample - 375) / 1000), "elapsed is never negative");
});

test("pause drops the timer and play restores the 3:27 span", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(123);
  sendState(chrome, 1, musicState({ duration: 207, position: 10, playbackRate: 0.7 }));
  assert.equal("timestamps" in activities(port).at(-1).activity, true);

  clock.advance(2600);
  sendState(chrome, 1, musicState({ duration: 207, position: 12, playbackRate: 0.7, paused: true }));
  assert.equal(activities(port).at(-1).activity, null, "no card is published while paused");

  clock.advance(2600);
  sendState(chrome, 1, musicState({ duration: 207, position: 12, playbackRate: 0.7 }));
  const resumed = activities(port).at(-1).activity.timestamps;
  assert.equal(resumed.end - resumed.start, 291, "resuming keeps the remaining wall span");
  const sample = BASE + 123 + 5200;
  assert.equal(Math.floor((sample + 375) / 1000) - resumed.start, 12, "resuming re-anchors to the live position");
});

test("a rate change mid-track re-anchors elapsed and follows the remaining wall span", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(123);
  sendState(chrome, 1, musicState({ duration: 207, position: 50, playbackRate: 1 }));
  const normal = activities(port).at(-1).activity.timestamps;
  assert.equal(normal.end - normal.start, 207);
  assert.equal(normal.start, Math.floor((BASE + 123) / 1000) - 50);

  clock.advance(3000);
  sendState(chrome, 1, musicState({ duration: 207, position: 53.9, playbackRate: 1.3 }));
  const fast = activities(port).at(-1).activity.timestamps;
  assert.equal(fast.end - fast.start, 171, "1.30x shortens the remaining wall span");
  assert.equal(fast.start, Math.floor((BASE + 3123) / 1000) - 53, "a faster rate re-anchors on the event");

  clock.advance(2800);
  sendState(chrome, 1, musicState({ duration: 207, position: 56, playbackRate: 0.7 }));
  const slow = activities(port).at(-1).activity.timestamps;
  assert.equal(slow.end - slow.start, 272, "0.70x lengthens the remaining wall span");
  assert.equal(slow.start, Math.floor((BASE + 5923) / 1000) - 56, "a slower rate re-anchors on the event");
});

test("a track at position zero reads 0:00 at every rate", async () => {
  for (const [rate, span] of [[0.7, 296], [1, 207], [1.3, 160]]) {
    const { chrome, clock, port } = await boot();
    connect(port);
    clock.advance(123);
    sendState(chrome, 1, musicState({ duration: 207, position: 0, playbackRate: rate }));
    const sample = BASE + 123;
    const { start, end } = activities(port).at(-1).activity.timestamps;
    assert.equal(end - start, span, `the full wall span at ${rate}x`);
    assert.equal(Math.floor(sample / 1000) - start, 0, `elapsed starts at zero at ${rate}x`);
  }
});

test("at 1.5x a second update one second later waits for the 2500 ms interval", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(1000);
  sendState(chrome, 1, musicState({ playbackRate: 1.5, position: 10 }));
  assert.equal(activities(port).length, 1);

  clock.advance(1000);
  sendState(chrome, 1, musicState({ playbackRate: 1.5, position: 12.4 }));
  assert.equal(activities(port).length, 1, "the 2.5 s interval holds");

  clock.advance(1499);
  assert.equal(activities(port).length, 1, "one millisecond early");
  clock.advance(1);
  assert.equal(activities(port).length, 2, "published at 2500 ms");
});

test("a rate-scaled stream still spends only eight updates per 20 s", () => {
  const clock = fakeClock();
  const { limiter, sent } = makeLimiter(clock);

  for (let i = 1; i <= MAX_UPDATES; i += 1) {
    limiter.push({ details: `send ${i}` }, { rateScaled: true });
    if (i < MAX_UPDATES) clock.advance(RATE_INTERVAL_MS);
  }
  assert.equal(sent.length, MAX_UPDATES, "2.5 s apart fills the window exactly");

  limiter.push({ details: "sixth" }, { rateScaled: true });
  assert.equal(sent.length, MAX_UPDATES, "a sixth inside the window is deferred");

  clock.advance(RATE_INTERVAL_MS - 1);
  assert.equal(sent.length, MAX_UPDATES, "the window is still full");
  clock.advance(UPDATE_WINDOW_MS);
  assert.equal(sent.length, MAX_UPDATES + 1);
  assert.equal(sent.at(-1).details, "sixth");
});

test("at 1x the ninth update inside twenty seconds is still deferred", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  for (let tick = 1; tick <= 9; tick += 1) {
    clock.advance(2000);
    sendState(chrome, 1, musicState({ playbackRate: 1, position: 1 + 3 * tick }));
  }
  assert.equal(activities(port).length, MAX_UPDATES, "the default budget is unchanged at 1x");
});

test("a track change at 1.5x still publishes at once", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(500);
  sendState(chrome, 1, musicState({ playbackRate: 1.5, position: 10 }));
  assert.equal(activities(port).length, 1);

  clock.advance(1000);
  sendState(
    chrome,
    1,
    musicState({ playbackRate: 1.5, title: "Next Song", mediaId: "song456", position: 10.3 })
  );
  const frames = activities(port);
  assert.equal(frames.length, 2, "a new identity is urgent, inside the interval");
  assert.equal(frames.at(-1).activity.details, "Next Song");
  assert.equal(
    frames.at(-1).activity.timestamps.start,
    Math.floor((BASE + 1500) / 1000) - 10,
    "the urgent send re-anchors on the player event"
  );
});

test("a new track 200 ms after the last publish goes out at once", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ title: "Song A" }));
  assert.equal(activities(port).length, 1);

  clock.advance(1000);
  sendState(chrome, 1, musicState({ title: "Song B", mediaId: "song456" }));
  let frames = activities(port);
  assert.equal(frames.length, 2, "a different identity is urgent");
  assert.equal(frames.at(-1).activity.details, "Song B");

  clock.advance(1000);
  sendState(chrome, 1, musicState({ title: "Song B", album: "Another Album", mediaId: "song456" }));
  frames = activities(port);
  assert.equal(frames.length, 3, "a new album line is urgent too");
  assert.equal(frames.at(-1).activity.assets.large_text, "Another Album");
});

test("a seek keeps the identity and waits for the 1.5 s gap", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ position: 1 }));
  assert.equal(activities(port).length, 1);

  clock.advance(200);
  sendState(chrome, 1, musicState({ position: 180 }));
  assert.equal(activities(port).length, 1, "a seek is an ordinary update, not urgent");

  clock.advance(MIN_GAP_MS - 200 - 1);
  assert.equal(activities(port).length, 1, "still inside the gap");

  clock.advance(1);
  const frames = activities(port);
  assert.equal(frames.length, 2, "published once the gap opens");
  assert.equal(frames.at(-1).activity.timestamps.start, Math.floor((BASE + 200) / 1000) - 180);
});

test("a state that returns to the published one drops the queued payload", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  const published = musicState({ at: BASE, position: 1 });
  sendState(chrome, 1, published);
  assert.equal(activities(port).length, 1);

  clock.advance(200);
  sendState(chrome, 1, musicState({ at: BASE, position: 180 }));
  assert.equal(activities(port).length, 1, "the seek is queued inside the gap");

  clock.advance(200);
  sendState(chrome, 1, published);
  assert.equal(activities(port).length, 1, "back to the published state: nothing new to send");

  clock.advance(MIN_GAP_MS * 2);
  const frames = activities(port);
  assert.equal(frames.length, 1, "the queued seek never fires after the truth returned");
  assert.equal(frames.at(-1).activity.timestamps.start, Math.floor(BASE / 1000) - 1);
});

test("ten urgent changes in one window never exceed the send budget", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  for (let i = 1; i <= 10; i += 1) {
    clock.advance(1000);
    sendState(chrome, i, musicState({ title: `Song ${i}`, mediaId: `media${i}` }));
  }
  assert.equal(activities(port).length, MAX_UPDATES, "urgency never spends past the ceiling");

  clock.advance(UPDATE_WINDOW_MS);
  const frames = activities(port);
  assert.equal(frames.length, MAX_UPDATES + 1);
  assert.equal(frames.at(-1).activity.details, "Song 10");
});

test("the outgoing SET_ACTIVITY frame carries artist state, display type 1 and real timestamps", async () => {
  const { chrome, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ duration: 184, position: 42 }));

  const frame = activities(port).at(-1);
  assert.equal(frame.activity.state, "An Artist");
  assert.equal(frame.activity.status_display_type, 1);
  assert.equal(frame.activity.name, "YouTube Music");
  assert.equal(frame.activity.details, "A Song");
  assert.deepEqual(frame.activity.timestamps, {
    start: Math.floor(BASE / 1000) - 42,
    end: Math.floor(BASE / 1000) - 42 + 184,
  });
});

test("a port loss keeps the desired state and replays it after the reconnect", async () => {
  const { chrome, clock, worker, port } = await boot();
  connect(port);
  sendState(chrome, 2, musicState({ position: 4 }));
  assert.equal(activities(port).length, 1);

  port.onDisconnect.fire();
  assert.equal(worker.status().bridgeState, "waiting");

  sendState(chrome, 2, musicState({ position: 40 }));
  assert.equal(activities(port).length, 1, "nothing is sent down a dead port");

  clock.advance(BACKOFF_MIN_MS);
  assert.equal(chrome.ports.length, 2);
  const reconnected = chrome.ports[1];
  assert.equal(reconnected.sent[0].t, "hello");

  connect(reconnected);
  const replay = activities(reconnected);
  assert.equal(replay.length, 1);
  assert.equal(replay[0].activity.timestamps.start, Math.floor(BASE / 1000) - 40);
});

test("a port loss drops the deferred payload and the reconnect sends only the current one", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ position: 1 }));
  assert.equal(activities(port).length, 1);

  clock.advance(200);
  sendState(chrome, 1, musicState({ position: 180 }));
  assert.equal(activities(port).length, 1, "the seek is deferred inside the gap");

  port.onDisconnect.fire();
  sendState(chrome, 1, musicState({ position: 190 }));
  clock.advance(BACKOFF_MIN_MS);
  const reconnected = chrome.ports[1];
  assert.equal(reconnected.sent[0].t, "hello");

  clock.advance(MIN_GAP_MS - 200 - BACKOFF_MIN_MS);
  assert.equal(activities(reconnected).length, 0, "a dead port's queue is dropped, never replayed");

  connect(reconnected);
  const replay = activities(reconnected);
  assert.equal(replay.length, 1);
  assert.equal(replay[0].activity.timestamps.start, Math.floor((BASE + 200) / 1000) - 190);
});

test("a delayed close from the replaced port cannot disconnect its replacement", async () => {
  const { chrome, clock, worker, port: oldPort } = await boot();
  connect(oldPort);
  sendState(chrome, 1, musicState());
  const delayedClose = oldPort.onDisconnect.snapshot()[0];
  oldPort.onDisconnect.fire();
  clock.advance(BACKOFF_MIN_MS);

  const replacement = chrome.ports[1];
  assert.ok(replacement);
  delayedClose(); // a queued old-socket close runs after the replacement exists
  connect(replacement);

  assert.equal(worker.status().bridgeState, "connected");
  clock.advance(BACKOFF_MIN_MS);
  assert.equal(chrome.ports.length, 2, "the stale close must not schedule another reconnect");
});

test("a clear while reconnect handshake is held is what the replacement publishes", async () => {
  const { chrome, clock, port: oldPort } = await boot();
  connect(oldPort);
  sendState(chrome, 1, musicState({ title: "Old song" }));
  oldPort.onDisconnect.fire();
  clock.advance(BACKOFF_MIN_MS);

  const replacement = chrome.ports[1];
  assert.equal(replacement.sent[0].t, "hello");
  sendGone(chrome, 1);
  connect(replacement);

  const sent = activities(replacement);
  assert.equal(sent.at(-1).activity, null);
  assert.equal(sent.some((frame) => frame.activity?.details === "Old song"), false);
});

test("a changed activity while reconnect handshake is held replaces the stale one", async () => {
  const { chrome, clock, port: oldPort } = await boot();
  connect(oldPort);
  sendState(chrome, 1, musicState({ title: "Old song" }));
  oldPort.onDisconnect.fire();
  clock.advance(BACKOFF_MIN_MS);

  const replacement = chrome.ports[1];
  sendState(chrome, 1, musicState({ title: "New song" }));
  connect(replacement);

  const sent = activities(replacement);
  assert.equal(sent.at(-1).activity.details, "New song");
  assert.equal(sent.some((frame) => frame.activity?.details === "Old song"), false);
});

test("a tab-scoped gone clears Music presence", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState());
  assert.equal(activities(port).length, 1);

  clock.advance(1000);
  sendGone(chrome, 1);
  clock.advance(1000);
  const frames = activities(port);
  assert.equal(frames.length, 2);
  assert.equal(frames.at(-1).source, "youtube-music");
  assert.equal(frames.at(-1).activity, null);
});

test("a gone with a null source still clears presence", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState());
  assert.equal(activities(port).length, 1);

  clock.advance(1000);
  chrome.runtime.onMessage.fire(
    { t: "ytmp-gone", source: null, scope: "tab" },
    sender(1, "https://music.youtube.com/"),
    () => {}
  );
  clock.advance(1000);
  const frames = activities(port);
  assert.equal(frames.length, 2);
  assert.equal(frames.at(-1).source, "youtube-music");
  assert.equal(frames.at(-1).activity, null);
});

test("a closed tab drops its state", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 7, musicState());
  assert.equal(activities(port).length, 1);

  clock.advance(1000);
  chrome.tabs.onRemoved.fire(7);
  clock.advance(1000);
  assert.equal(activities(port).at(-1).activity, null);
});

test("foreign senders, untrusted frames and cross-source URLs are ignored", async () => {
  const { chrome, port } = await boot();
  connect(port);

  chrome.runtime.onMessage.fire({ t: "ytmp-state", source: "youtube-music", state: musicState() }, {
    id: "other-extension",
    tab: { id: 1 },
    frameId: 0,
    url: "https://music.youtube.com/",
  }, () => {});

  sendState(chrome, 2, musicState(), 1);
  chrome.runtime.onMessage.fire({ t: "ytmp-state", source: "youtube-music", state: musicState() }, {
    id: "ext-test-id",
    frameId: 0,
  }, () => {});

  assert.equal(activities(port).length, 0);
});

test("status frames classify a closed pipe as waiting and a rejected id as error", async () => {
  const { worker, port } = await boot();
  port.onMessage.fire({
    t: "status",
    state: "waiting",
    transport: "discord-ipc",
    reason: "discord-closed",
    detail: "no Discord IPC pipe answered",
  });
  const waiting = worker.status();
  assert.equal(waiting.bridgeState, "waiting");
  assert.equal(waiting.reasonKind, "discord-closed");

  port.onMessage.fire({
    t: "status",
    state: "error",
    transport: "discord-ipc",
    reason: "rejected",
    detail: "invalid client id",
  });
  const error = worker.status();
  assert.equal(error.bridgeState, "error");
  assert.equal(error.reasonKind, "rejected");
});

test("the status payload carries the Music activity and is persisted for the popup", async () => {
  const { chrome, port } = await boot();
  connect(port);
  sendState(chrome, 2, musicState());

  let response;
  chrome.runtime.onMessage.fire({ t: "ytmp-get-status" }, { id: "ext-test-id" }, (value) => {
    response = value;
  });
  assert.equal(response.bridgeState, "connected");
  assert.equal(response.transportPreference, "ipc");
  assert.equal(response.activities["youtube-music"].details, "A Song");
  assert.equal(response.activities["youtube-music"].status_display_type, 1);

  const persisted = chrome.writes.filter((write) => write[STATUS_KEY]).at(-1);
  assert.ok(persisted, "status is written to extension storage");
  assert.equal(persisted[STATUS_KEY].activities["youtube-music"].state, "An Artist");
});

test("a stale pong degrades the reported and persisted status until any host frame arrives", async () => {
  const { chrome, clock, worker, port } = await boot();
  connect(port);
  assert.equal(worker.status().bridgeState, "connected");

  clock.advance(PONG_STALE_MS + 1);
  assert.equal(worker.status().bridgeState, "connecting");

  sendState(chrome, 1, musicState());
  const persisted = chrome.writes.filter((write) => write[STATUS_KEY]).at(-1);
  assert.equal(persisted[STATUS_KEY].bridgeState, "connecting");

  port.onMessage.fire({ t: "status", state: "connected", transport: "discord-ipc" });
  assert.equal(worker.status().bridgeState, "connected");
});

test("the status payload names desktop IPC and the transport the host chose", async () => {
  const { worker, port } = await boot();
  assert.equal(worker.status().transportPreference, "ipc");
  assert.equal(worker.status().transport, null, "nothing is chosen before the host speaks");

  port.onMessage.fire({ t: "status", state: "connected", transport: "discord-ipc" });
  assert.equal(worker.status().transport, "discord-ipc");

  port.onMessage.fire({ t: "status", state: "connected", transport: "carrier-pigeon" });
  assert.equal(worker.status().transport, "discord-ipc");

  port.onDisconnect.fire();
  assert.equal(worker.status().transport, null, "a dead port has no chosen transport");
});

test("a start clears Music presence the last session published and has no tab for", async () => {
  const status = { activities: { "youtube-music": { details: "Old Song" } } };
  const { chrome, port } = await boot({ status });
  connect(port);

  const frames = activities(port);
  assert.equal(frames.length, 2, "only the stale source is cleared");
  assert.ok(frames.every((frame) => frame.source === "youtube-music" && frame.activity === null));
});

test("a start with nothing published last time sends no clear", async () => {
  const status = { activities: { "youtube-music": null } };
  const { port } = await boot({ status });
  connect(port);
  assert.equal(activities(port).length, 0);
});

test("a corrupt persisted status is ignored, never thrown", async () => {
  for (const status of [null, "junk", { activities: "nope" }, { activities: { "youtube-music": "nope" } }]) {
    const { port } = await boot({ status });
    connect(port);
    assert.equal(activities(port).length, 0, JSON.stringify(status));
  }
});

test("a restored tab cannot republish over a stale published activity", async () => {
  const session = {
    [SESSION_TABS_KEY]: {
      "youtube-music": { 42: { state: musicState({ title: "Stored Song" }), at: BASE, rankAt: BASE } },
    },
  };
  const status = { activities: { "youtube-music": { details: "Old Song" } } };
  const { port, worker } = await boot({ session, status });
  connect(port);

  assert.deepEqual(presence(port), [], "a stored snapshot is not live playback");
  assert.ok(activities(port).some((frame) => frame.activity === null), "own prior presence is cleared");
  assert.equal(worker.status().activities["youtube-music"], null);
});

test("enabled:false opens no port, and a watchdog tick does not open one either", async () => {
  const { chrome, clock, worker } = await boot({ enabled: false });
  assert.equal(chrome.ports.length, 0);
  assert.equal(worker.status().bridgeState, "idle");

  clock.advance(TAB_TTL_MS + 1);
  chrome.alarms.onAlarm.fire({ name: ALARM_NAME });
  assert.equal(chrome.ports.length, 0);
});

test("turning presence off clears Music, closes the port and stays closed", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState());
  const before = activities(port).length;

  clock.advance(1000);
  chrome.storage.onChanged.fire({ enabled: { newValue: false } }, "local");

  const clears = activities(port).slice(before);
  assert.equal(clears.length, 1, "one clear for the one source");
  assert.equal(clears[0].activity, null);
  assert.equal(port.disconnected, true);

  clock.advance(12000);
  assert.equal(chrome.ports.length, 1, "no reconnect while presence is off");
});

test("turning presence back on reconnects and replays a live playing state", async () => {
  const { chrome } = await boot({ enabled: false });
  assert.equal(chrome.ports.length, 0);
  sendState(chrome, 51, musicState({ title: "Playing Now" }));

  chrome.storage.onChanged.fire({ enabled: { newValue: true } }, "local");
  assert.equal(chrome.ports.length, 1);
  assert.equal(chrome.ports[0].sent[0].t, "hello");
  connect(chrome.ports[0]);

  assert.equal(presence(chrome.ports[0]).at(-1).activity.details, "Playing Now");

  chrome.storage.onChanged.fire({ enabled: { newValue: undefined } }, "local");
  assert.equal(chrome.ports.length, 1, "a removed flag means enabled and is already connected");
});

test("a stale tab state is pruned by the watchdog and clears presence", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState());
  assert.equal(activities(port).length, 1);

  clock.advance(TAB_TTL_MS + 1);
  chrome.alarms.onAlarm.fire({ name: ALARM_NAME });

  assert.ok(port.sent.some((message) => message.t === "ping"));
  assert.equal(activities(port).at(-1).activity, null);
});

test("a watchdog tick 45 s later publishes no second frame: the anchor is the sample", async () => {
  const { chrome, clock, worker, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ position: 40, at: BASE }));
  const first = activities(port);
  assert.equal(first.length, 1);
  const anchor = first[0].activity.timestamps.start;
  assert.equal(anchor, Math.floor(BASE / 1000) - 40);

  clock.advance(45_000);
  chrome.alarms.onAlarm.fire({ name: ALARM_NAME });

  assert.equal(activities(port).length, 1, "the same sample is not a resend");
  assert.equal(worker.status().activities["youtube-music"].timestamps.start, anchor);
});

test("a later report from a paused tab does not move the playing tab's anchor", async () => {
  const { chrome, clock, worker, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ position: 40, at: BASE }));
  const anchor = activities(port)[0].activity.timestamps.start;

  clock.advance(45_000);
  sendState(chrome, 2, musicState({ title: "Paused Song", paused: true, position: 10, at: BASE + 45_000 }));

  assert.equal(worker.status().activities["youtube-music"].details, "A Song");
  assert.equal(worker.status().activities["youtube-music"].timestamps.start, anchor);
  assert.equal(activities(port).at(-1).activity.timestamps.start, anchor);
});

test("a future-dated sample falls back to the stored instant, not to the clock", async () => {
  const { chrome, clock, worker, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ position: 40, at: BASE + 60_000 }));
  const publish = activities(port);
  assert.equal(publish.length, 1);
  const anchor = Math.floor(BASE / 1000) - 40;
  assert.equal(publish[0].activity.timestamps.start, anchor);
  const frame = JSON.stringify(publish[0].activity);

  clock.advance(45_000);
  chrome.alarms.onAlarm.fire({ name: ALARM_NAME });
  clock.advance(45_000);
  chrome.alarms.onAlarm.fire({ name: ALARM_NAME });

  assert.equal(
    worker.status().activities["youtube-music"].timestamps.start,
    anchor,
    "a rejected sample must not re-anchor to the rebuild clock"
  );
  assert.equal(activities(port).length, 1, "only the first frame is published");
  assert.equal(
    JSON.stringify(worker.status().activities["youtube-music"]),
    frame,
    "the same sample rebuilds byte-identically"
  );
});

test("a worker sample stamped 3 s ahead never publishes a future start", async () => {
  const { chrome, clock, port } = await boot();
  connect(port);
  clock.advance(123);
  sendState(chrome, 1, musicState({ position: 40, at: BASE + 123 + 3000 }));
  const frames = activities(port);
  assert.equal(frames.length, 1);
  assert.equal(
    frames[0].activity.timestamps.start,
    Math.floor((BASE + 123) / 1000) - 40,
    "a future stamp inside the 5 s window must not move the start ahead"
  );
});

test("the same sample rebuilt 45 s later is byte-identical", async () => {
  const { chrome, clock, worker, port } = await boot();
  connect(port);
  sendState(chrome, 1, musicState({ position: 40, at: BASE }));
  const atPublish = JSON.stringify(worker.status().activities["youtube-music"]);

  clock.advance(45_000);
  chrome.alarms.onAlarm.fire({ name: ALARM_NAME });

  assert.equal(
    JSON.stringify(worker.status().activities["youtube-music"]),
    atPublish
  );
});

test("sampleAt refuses a sample instant from the future", () => {
  assert.equal(sampleAt({ state: { at: BASE + 60_000 }, at: BASE }, BASE), BASE);
  assert.equal(sampleAt({ state: { at: BASE - 1000 }, at: BASE }, BASE), BASE - 1000);
  assert.equal(sampleAt({ state: {}, at: BASE }, BASE), BASE);
  assert.equal(sampleAt({ state: {} }, BASE), BASE);
});

test("sampleAt rejects a future stamp inside the 5 s skew window", () => {
  assert.equal(sampleAt({ state: { at: BASE + 1 }, at: BASE }, BASE), BASE);
  assert.equal(sampleAt({ state: { at: BASE + 3000 }, at: BASE }, BASE), BASE);
  assert.equal(sampleAt({ state: { at: BASE + 5000 }, at: BASE }, BASE), BASE);
  assert.equal(sampleAt({ state: { at: BASE - 5000 }, at: BASE }, BASE), BASE - 5000);
  assert.equal(sampleAt({ state: { at: BASE - 60_000 }, at: BASE }, BASE), BASE - 60_000);
});

test("sampleAt takes the state's own stamp, else the report time", () => {
  assert.equal(sampleAt({ state: { at: BASE - 250 }, at: BASE }, BASE), BASE - 250);
  assert.equal(sampleAt({ state: {}, at: BASE }), BASE);
  assert.equal(sampleAt({ state: { at: "junk" }, at: BASE }), BASE);
  assert.equal(sampleAt({ state: { at: null }, at: BASE }), BASE);
  assert.equal(sampleAt({ state: {} }, BASE - 1000), BASE - 1000);
  assert.equal(sampleAt(null, BASE), BASE);
});

test("pickBestTab prefers playing, then the fresher report", () => {
  const entries = [
    { state: { title: "Older playing" }, at: 1, rankAt: 1 },
    { state: { title: "Newer playing" }, at: 2, rankAt: 2 },
    { state: { title: "Paused" }, at: 9, rankAt: 9 },
    { state: { title: null }, at: 10, rankAt: 10 },
  ];
  entries[0].state.paused = false;
  entries[1].state.paused = false;
  entries[2].state.paused = true;
  assert.equal(pickBestTab(entries).state.title, "Newer playing");

  entries[0].at = 3;
  entries[0].rankAt = 3;
  assert.equal(pickBestTab(entries).state.title, "Older playing");

  entries[1].state.paused = true;
  entries[1].rankAt = 1;
  assert.equal(pickBestTab(entries).state.title, "Older playing");
});

test("tab state is mirrored to storage.session on every change", async () => {
  const { chrome, port } = await boot();
  connect(port);
  sendState(chrome, 5, musicState());

  const stored = chrome.sessionStore[SESSION_TABS_KEY];
  assert.equal(stored["youtube-music"]["5"].state.title, "A Song");
  assert.equal(stored["youtube-music"]["5"].at, BASE);

  sendGone(chrome, 5);
  assert.equal(chrome.sessionStore[SESSION_TABS_KEY]["youtube-music"]["5"], undefined);
});

test("a fresh worker needs a live report before it replays restored Music state", async () => {
  const first = await boot();
  connect(first.port);
  first.chrome.runtime.onMessage.fire(
    { t: "ytmp-state", source: "youtube-music", state: musicState({ title: "Persisted Song", position: 7 }) },
    sender(11, musicState().pageUrl),
    () => {}
  );

  const snapshot = first.chrome.sessionStore[SESSION_TABS_KEY];
  assert.ok(snapshot && snapshot["youtube-music"]["11"]);

  const second = await boot({ session: { [SESSION_TABS_KEY]: snapshot } });
  assert.deepEqual(presence(second.port), [], "a restored snapshot is not live playback");

  sendState(second.chrome, 11, musicState({ title: "Persisted Song", position: 7 }));
  const handedOver = presence(second.port);
  assert.equal(handedOver.length, 1, "a live report reaches the host while connecting");
  assert.equal(handedOver[0].activity.details, "Persisted Song");
  assert.equal(handedOver[0].activity.timestamps.start, Math.floor(BASE / 1000) - 7);
  assert.equal(handedOver[0].activity.type, 2);

  connect(second.port);
  const replay = presence(second.port);
  assert.equal(replay.length, 2, "the live source is replayed once the host is connected");
  assert.equal(second.worker.status().activities["youtube-music"].details, "Persisted Song");
});

test("a corrupt or missing session value is ignored without breaking the worker", async () => {
  const cases = [
    {},
    { [SESSION_TABS_KEY]: "garbage" },
    { [SESSION_TABS_KEY]: { "youtube-music": [1, 2] } },
    {
      [SESSION_TABS_KEY]: {
        "youtube-music": {
          notATab: { state: musicState(), at: BASE },
          1: { state: "nope", at: BASE },
          2: { state: musicState(), at: "never" },
          3: { state: musicState() },
        },
      },
    },
  ];

  for (const session of cases) {
    const { chrome, port, worker } = await boot({ session });
    connect(port);
    assert.equal(activities(port).length, 0, `no activity for ${JSON.stringify(session)}`);
    assert.equal(worker.status().bridgeState, "connected");
    assert.deepEqual(worker.status().activities, { "youtube-music": null });
  }
});

test("a report that lands before the restore resolves does not clobber the stored map", async () => {
  const stored = {
    "youtube-music": {
      21: { state: musicState({ title: "Stored Song" }), at: BASE - 5000, rankAt: BASE - 5000 },
    },
  };
  const chrome = fakeChrome({ session: { [SESSION_TABS_KEY]: stored } });
  const clock = fakeClock();
  const worker = createWorker({
    chrome,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  wire(worker, chrome);

  const starting = worker.start();
  chrome.runtime.onMessage.fire(
    { t: "ytmp-state", source: "youtube-music", state: musicState({ title: "Live Song" }) },
    sender(22, musicState().pageUrl),
    () => {}
  );
  await starting;

  connect(chrome.ports[0]);
  const replay = activities(chrome.ports[0]);
  assert.equal(replay.find((frame) => frame.activity).activity.details, "Live Song");

  const after = chrome.sessionStore[SESSION_TABS_KEY];
  assert.ok(after["youtube-music"]["21"], "the stored tab survives an early report");
  assert.ok(after["youtube-music"]["22"], "the early tab is persisted once the restore has settled");
});

test("a restored snapshot with no live report publishes nothing", async () => {
  const stored = {
    "youtube-music": { 31: { state: musicState({ title: "Still Listening" }), at: BASE, rankAt: BASE } },
  };
  const { chrome, port } = await boot({ session: { [SESSION_TABS_KEY]: stored } });
  connect(port);

  assert.deepEqual(activities(port), [], "a stored snapshot alone is not presence");
});

test("a restored playing snapshot with no live report does not publish", async () => {
  const session = {
    [SESSION_TABS_KEY]: {
      "youtube-music": {
        41: { state: musicState({ title: "Stale Song" }), at: BASE - 60_000, rankAt: BASE - 60_000 },
      },
    },
  };
  const status = { activities: { "youtube-music": { details: "Old Song" } } };
  const { chrome, port, worker } = await boot({ session, status });
  connect(port);

  assert.deepEqual(presence(port), [], "a persisted snapshot is not live presence");
  assert.equal(worker.status().activities["youtube-music"], null);
  assert.ok(activities(port).some((frame) => frame.activity === null), "own prior presence is cleared");
});

test("a live report publishes while a stale snapshot stays silent", async () => {
  const session = {
    [SESSION_TABS_KEY]: {
      "youtube-music": {
        41: { state: musicState({ title: "Stale Song" }), at: BASE - 60_000, rankAt: BASE - 60_000 },
      },
    },
  };
  const { chrome, port } = await boot({ session });
  connect(port);

  assert.deepEqual(presence(port), [], "the stale snapshot alone publishes nothing");
  sendState(chrome, 42, musicState({ title: "Live Song" }));
  assert.equal(presence(port).at(-1).activity.details, "Live Song", "a live report still publishes");
  assert.equal(presence(port).filter((frame) => frame.activity.details === "Stale Song").length, 0);
});

test("a paused report clears own presence instead of publishing a card", async () => {
  const { chrome, clock, port, worker } = await boot();
  connect(port);
  sendState(chrome, 1, musicState());
  assert.equal(presence(port).at(-1).activity.details, "A Song");

  clock.advance(1000);
  sendState(chrome, 1, musicState({ paused: true }));
  clock.advance(1000);
  assert.deepEqual(
    presence(port).map((frame) => frame.activity.details),
    ["A Song"],
    "no card is published while paused"
  );
  assert.equal(activities(port).at(-1).activity, null, "own presence is cleared once");
  assert.equal(worker.status().activities["youtube-music"], null);

  clock.advance(1000);
  sendState(chrome, 1, musicState({ title: "Back On", paused: false, position: 3 }));
  clock.advance(1000);
  assert.equal(presence(port).at(-1).activity.details, "Back On", "resume republishes");
  assert.ok(presence(port).at(-1).activity.timestamps, "resumed card carries a timer again");
});

test("a desired activity is handed over while the bridge is still connecting", async () => {
  const { chrome, port, worker } = await boot();
  sendState(chrome, 1, musicState());

  assert.equal(port.sent[0].t, "hello", "the hello goes out before any activity");
  assert.equal(worker.status().bridgeState, "connecting");
  const frames = activities(port);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].source, "youtube-music");
  assert.equal(frames[0].activity.details, "A Song");
  assert.equal(frames[0].activity.status_display_type, 1);
});

test("a connecting bridge sends through the budget and the newest report wins", async () => {
  const { chrome, clock, port } = await boot();
  for (let i = 1; i <= 10; i += 1) {
    clock.advance(1000);
    sendState(chrome, i, musicState({ title: `Song ${i}`, position: i }));
  }
  assert.equal(activities(port).length, MAX_UPDATES, "a connecting bridge is not spammed");

  clock.advance(20001);
  const frames = activities(port);
  assert.equal(frames.length, MAX_UPDATES + 1, "one deferred send after the window");
  assert.equal(frames.at(-1).activity.details, "Song 10");
});

test("a waiting bridge hands the activity over so the host can arm its reconnect", async () => {
  const { chrome, port, worker } = await boot();
  port.onMessage.fire({
    t: "status",
    state: "waiting",
    transport: "discord-ipc",
    reason: "discord-closed",
    detail: "no Discord IPC pipe answered on 10 path(s)",
  });
  assert.equal(worker.status().bridgeState, "waiting");
  assert.equal(worker.status().reasonKind, "discord-closed", "the host's hint is not dropped");

  sendState(chrome, 1, musicState());
  assert.equal(activities(port).length, 1, "the host keeps the last activity and retries");
});

test("an error or an unknown bridge state never hands an activity over", async () => {
  const { chrome, port } = await boot();
  port.onMessage.fire({
    t: "status",
    state: "error",
    transport: "discord-ipc",
    reason: "rejected",
    detail: "invalid client id",
  });
  sendState(chrome, 1, musicState());
  assert.equal(activities(port).length, 0, "a rejected id is not retried with an activity");

  port.onMessage.fire({ t: "status", state: "percolating", transport: "discord-ipc" });
  sendState(chrome, 2, musicState());
  assert.equal(activities(port).length, 0, "an unknown state is never guessed into a send");
});
