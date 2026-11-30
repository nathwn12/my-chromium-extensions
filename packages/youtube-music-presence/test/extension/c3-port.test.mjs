import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_UPDATES, createCoalescingLimiter } from "../../background.js";

const here = dirname(fileURLToPath(import.meta.url));
const base = join(here, "..", "..");
const extractSource = readFileSync(join(base, "extract-youtube.js"), "utf8");
const contentSource = readFileSync(join(base, "content.js"), "utf8");
const pkg = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));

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
    cancel(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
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

test("C3: the budget is five frames per 20s, clears and force included, 1s apart", () => {
  assert.equal(MAX_UPDATES, 5, "five activity frames per rolling 20s");
  const clock = fakeClock();
  const sent = [];
  const limiter = createCoalescingLimiter({
    send: (value) => sent.push({ at: clock.now(), value }),
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  for (let i = 0; i < 6; i += 1) {
    limiter.push({ details: "s" + i }, { urgent: true, force: i === 5 });
    clock.advance(1000);
  }
  assert.equal(sent.length, 5, "the sixth forced frame does not bypass the ceiling");
  limiter.push(null, { force: true });
  assert.equal(sent.length, 5, "a forced clear is counted too");
  clock.advance(16000);
  assert.equal(sent.at(-1).value, null, "the deferred clear is replayed");
  for (let i = 1; i < sent.length; i += 1) {
    assert.ok(sent[i].at - sent[i - 1].at >= 1000, "frames are at least 1s apart");
  }
});

test("C3: urgent sends skip only the rate floor, never the 1s gap", () => {
  const clock = fakeClock();
  const sent = [];
  const limiter = createCoalescingLimiter({
    send: (value) => sent.push({ at: clock.now(), value }),
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  limiter.push("one", { rateScaled: true });
  limiter.push("urgent", { urgent: true, rateScaled: true });
  assert.equal(sent.length, 1, "urgent cannot send twice in the same second");
  clock.advance(1000);
  assert.deepEqual(sent.map((frame) => frame.value), ["one", "urgent"]);
});

test("F11: the package exposes the native host selftest", () => {
  assert.equal(pkg.scripts.selftest, "node native/host.mjs --selftest");
});

const ID = "aaaaaaaaaaa";
const WATCH = "https://music.youtube.com/watch?v=" + ID;

test("F9: a cold replay with no title but an exact video id is published", () => {
  const sent = [];
  const node = { getAttribute: (name) => (name === "href" ? WATCH : null), textContent: "" };
  const doc = {
    readyState: "complete",
    visibilityState: "visible",
    title: "",
    querySelector(selector) {
      return selector === "ytmusic-player-bar .title a" ? node : null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const chrome = {
    runtime: { lastError: null, sendMessage(message, cb) { sent.push(message); if (cb) cb(); } },
    storage: {
      local: { get: (_keys, cb) => cb({ enabled: true }) },
      onChanged: { addListener() {} },
    },
  };
  const ctx = createContext({
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite, RegExp,
    parseInt, parseFloat, Date: { now: () => 1_700_000_000_000 },
    document: doc,
    window: { addEventListener() {} },
    chrome,
    navigator: { mediaSession: { playbackState: "playing", metadata: null } },
    location: { href: WATCH },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(extractSource, ctx);
  runInContext(contentSource, ctx);
  assert.ok(
    sent.some((message) => message.t === "ytmp-state"),
    "the titleless playing sample reaches the worker"
  );
});

test("F10: a withheld read keeps the credited total and advances the playhead", () => {
  let next = {
    title: "First Song", channel: "Artist", trackUrl: WATCH, mediaId: ID,
    duration: 200, position: 10, paused: false, playbackRate: 1, visible: true,
  };
  let now = 1_700_000_000_000;
  const messages = [];
  const docListeners = new Map();
  const intervals = new Map();
  const add = (bag) => (type, fn) => {
    if (!bag.has(type)) bag.set(type, []);
    bag.get(type).push(fn);
  };
  const doc = {
    readyState: "complete", visibilityState: "visible",
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: add(docListeners),
  };
  const chrome = {
    runtime: { lastError: null, sendMessage(message, cb) { messages.push(message); if (cb) cb(); } },
  };
  const sandbox = {
    document: doc,
    window: { addEventListener() {} },
    location: { href: WATCH },
    navigator: {},
    chrome,
    Date: { now: () => now },
    setInterval(fn, ms) { intervals.set("poll", { fn, ms }); return 1; },
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    YoutubeExtract: {
      read: () => ({ ...next }),
      sourceForLocation: () => "youtube-music",
      mediaSourceOf: () => null,
      clockAgreesOf: () => false,
    },
  };
  runInContext(contentSource, createContext(sandbox), { filename: "content.js" });
  const states = () => messages.filter((message) => message.t === "ytmp-state").map((message) => message.state);
  assert.equal(states()[0].duration, 200);
  now += 5000;
  next = { ...next, duration: 2, position: 2 };
  intervals.get("poll").fn();
  const held = states().at(-1);
  assert.equal(held.duration, 200, "the credited total survives the withheld read");
  assert.ok(held.position > 0, "the playhead advances from the credited sample");
});
