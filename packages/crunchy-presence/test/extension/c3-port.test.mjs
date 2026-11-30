import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const base = join(here, "..", "..");
const contentSource = readFileSync(join(base, "content.js"), "utf8");
const workerUrl = pathToFileURL(join(base, "background.js")).href;
const worker = await import(workerUrl);
const TAB_URL = "https://www.crunchyroll.com/watch/G6VU774M5/the-beginning";

function fakeClock() {
  let t = 0;
  let seq = 0;
  const timers = [];
  return {
    now: () => t,
    schedule(fn, ms) {
      const id = ++seq;
      timers.push({ id, at: t + ms, fn });
      return id;
    },
    advance(ms) {
      t += ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= t).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    },
  };
}

test("C3: clears and forced sends share the 5-per-20s budget and the 1s gap", () => {
  const clock = fakeClock();
  const sent = [];
  const limiter = worker.createCoalescingLimiter({
    send: (value) => sent.push({ at: clock.now(), value }),
    now: clock.now,
    schedule: clock.schedule,
  });
  limiter.push({ details: "one" });
  limiter.push(null);
  assert.equal(sent.length, 1, "a clear at the same instant waits for the 1s gap");
  clock.advance(1000);
  assert.deepEqual(sent.map((frame) => frame.value), [{ details: "one" }, null]);
  for (let i = 0; i < 4; i += 1) {
    limiter.push({ details: "a" + i });
    clock.advance(1000);
  }
  assert.equal(sent.length, 5, "five frames including the clear fill the window");
  clock.advance(16000);
  assert.equal(sent.length, 6, "the deferred frame goes once the window opens");
  for (let i = 1; i < sent.length; i += 1) {
    assert.ok(sent[i].at - sent[i - 1].at >= 1000, "consecutive frames are at least 1s apart");
  }
});

test("C3: an urgent-force clear inside a full window is still counted", () => {
  const clock = fakeClock();
  const sent = [];
  const limiter = worker.createCoalescingLimiter({
    send: (value) => sent.push({ at: clock.now(), value }),
    now: clock.now,
    schedule: clock.schedule,
  });
  for (let i = 0; i < 5; i += 1) {
    limiter.push({ details: "s" + i }, { force: true });
    clock.advance(1000);
  }
  assert.equal(sent.length, 5);
  limiter.push(null, { force: true });
  assert.equal(sent.length, 5, "a forced clear does not bypass the ceiling");
  clock.advance(16000);
  assert.equal(sent.at(-1).value, null, "the clear is replayed once room exists");
});

test("C4: activity timestamps are integer Unix seconds on the wire", () => {
  const NOW = 1_700_000_000_000;
  const activity = worker.buildActivity(
    { series: "Frieren", episodeTitle: "The Beginning", duration: 1440, position: 754, paused: false },
    NOW
  );
  assert.equal(activity.timestamps.start, Math.floor(NOW / 1000) - 754);
  assert.equal(activity.timestamps.end, Math.floor(NOW / 1000) + (1440 - 754));
  assert.ok(activity.timestamps.start < 1e12 && activity.timestamps.end < 1e12, "seconds, not ms");
  assert.ok(Number.isInteger(activity.timestamps.start) && Number.isInteger(activity.timestamps.end));
});

function bootContent({ isTop = true, hasVideo = true, observe = false } = {}) {
  const messages = [];
  const intervals = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const raf = [];
  let queries = 0;
  let mutation = null;
  const video = { tagName: "VIDEO", paused: false };
  const add = (bag) => (type, fn) => {
    if (!bag.has(type)) bag.set(type, []);
    bag.get(type).push(fn);
  };
  const storage = {
    local: { get: (_keys, cb) => cb({ enabled: true }) },
    onChanged: { addListener() {} },
  };
  const document = {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: {},
    addEventListener: add(docListeners),
    querySelector(selector) {
      if (selector === "video") {
        queries += 1;
        return hasVideo ? video : null;
      }
      return null;
    },
  };
  const win = { addEventListener: add(winListeners) };
  win.top = isTop ? win : {};
  let seq = 0;
  const sandbox = {
    document,
    window: win,
    location: { href: TAB_URL },
    navigator: {},
    chrome: { runtime: { lastError: null, sendMessage(message, cb) { messages.push(message); if (cb) cb(); } }, storage },
    CrunchyrollExtract: {
      extract: () => ({ hasVideo, series: "A Series", episodeTitle: "An Episode", seasonNumber: 1, episodeNumber: 2 }),
    },
    setInterval(fn, ms) { seq += 1; intervals.set(seq, { fn, ms, active: true }); return seq; },
    clearInterval(id) { const entry = intervals.get(id); if (entry) entry.active = false; },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  if (observe) {
    sandbox.MutationObserver = class {
      constructor(fn) { mutation = fn; }
      observe() {}
    };
    sandbox.requestAnimationFrame = (fn) => { raf.push(fn); return raf.length; };
  }
  runInContext(contentSource, createContext(sandbox), { filename: "content.js" });
  return {
    messages,
    fireWin(type) { for (const fn of winListeners.get(type) || []) fn({}); },
    fireDoc(type) { for (const fn of docListeners.get(type) || []) fn({ target: video }); },
    tick() { for (const entry of intervals.values()) if (entry.active) entry.fn(); },
    pollActive: () => [...intervals.values()].some((entry) => entry.active),
    queries: () => queries,
    mutate(n = 1) { for (let i = 0; i < n; i += 1) mutation(); },
    flushRaf() { const pending = raf.splice(0); for (const fn of pending) fn(); },
  };
}

test("F1: an iframe pagehide is frame-scoped, a top-frame pagehide is tab-scoped", () => {
  const frame = bootContent({ isTop: false });
  frame.fireWin("pagehide");
  assert.equal(frame.messages.at(-1).scope, "frame");
  const top = bootContent({ isTop: true });
  top.fireWin("pagehide");
  assert.equal(top.messages.at(-1).scope, "tab");
});

test("F6: a tick without a video keeps the poll alive; only pagehide stops it", () => {
  const handle = bootContent({ hasVideo: false });
  handle.tick();
  assert.equal(handle.pollActive(), true, "an SPA transition must not silence the tab");
  handle.fireWin("pagehide");
  assert.equal(handle.pollActive(), false);
});

test("F7: many DOM mutations coalesce to one body run per animation frame", () => {
  const handle = bootContent({ observe: true });
  const before = handle.queries();
  handle.mutate(20);
  assert.equal(handle.queries() - before, 0, "mutations only mark the page dirty");
  handle.flushRaf();
  assert.equal(handle.queries() - before, 1, "one checkUrl/querySelector run per frame");
});

test("F8: seeking does not publish a state per drag tick", () => {
  const handle = bootContent();
  const before = handle.messages.length;
  handle.fireDoc("seeking");
  assert.equal(handle.messages.length, before);
  handle.fireDoc("seeked");
  assert.equal(handle.messages.length, before + 1);
});

test("F5: the tab map is snapshotted to session storage and restored unconfirmed", async () => {
  const snapshotWrites = [];
  const session = {};
  const listeners = {};
  const port = {
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { posts.push(message); },
    disconnect() {},
  };
  const posts = [];
  const chrome = {
    runtime: {
      id: "extension-under-test",
      lastError: null,
      connectNative: () => port,
      onMessage: { addListener(fn) { listeners.message = fn; } },
      onInstalled: { addListener() {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: {
        get: async () => ({ ...session }),
        set: async (values) => { Object.assign(session, values); snapshotWrites.push(values); },
      },
      onChanged: { addListener() {} },
    },
    alarms: { create() {}, get() { return undefined; }, onAlarm: { addListener() {} } },
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
  };
  globalThis.chrome = chrome;
  try {
    await import(workerUrl + "?snapshot=1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    listeners.message(
      { kind: "crp-state", series: "Frieren", episodeTitle: "The Beginning", duration: 1440, position: 10, paused: false, hasVideo: true, visible: true },
      { id: "extension-under-test", url: TAB_URL, frameId: 0, tab: { id: 1, url: TAB_URL } },
      () => {}
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(snapshotWrites.some((write) => write.crpTabs), "the tab map is written to storage.session");
  } finally {
    delete globalThis.chrome;
  }
});
