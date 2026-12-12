// One navigation event storm must cost at most one frame per real change.
// YouTube Music fires yt-page-data-updated on unrelated UI work, and a track
// change fires both a media event and the URL settle; an unchanged re-read is
// a duplicate card on the shared send budget and can shift the card's anchor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("..", import.meta.url));
const code = readFileSync(join(dir, "content.js"), "utf8");

function add(map, type, fn) {
  (map[type] = map[type] || []).push(fn);
}

function timers() {
  let nowMs = 1700000000000;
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
      for (let guard = 0; guard < 1000; guard += 1) {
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

function harness() {
  const clock = timers();
  const listeners = Object.create(null);
  const windowListeners = Object.create(null);
  const sent = [];
  let enabledListener = null;
  const A = { title: "Alpha", channel: "Artist", trackUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
    mediaId: "aaaaaaaaaaa", pageUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
    paused: false, position: 10, duration: 200, playbackRate: 1 };
  let state = A;
  const doc = {
    readyState: "complete",
    visibilityState: "visible",
    addEventListener: (type, fn) => add(listeners, type, fn),
  };
  const win = { addEventListener: (type, fn) => add(windowListeners, type, fn) };
  const chrome = {
    runtime: { lastError: null, sendMessage: (message, cb) => { sent.push(JSON.parse(JSON.stringify(message))); if (cb) cb(); } },
    storage: {
      local: { get: (_keys, cb) => cb({ enabled: { "youtube-music": true } }) },
      onChanged: { addListener: (fn) => { enabledListener = fn; } },
    },
  };
  const ctx = createContext({
    document: doc,
    window: win,
    chrome,
    navigator: {},
    location: { href: "https://music.youtube.com/watch?v=aaaaaaaaaaa" },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite, URL,
    Date: { now: () => clock.now() },
    YoutubeExtract: {
      read: () => ({ ...state }),
      sourceForLocation: () => "youtube-music",
      mediaSourceOf: () => null,
      clockAgreesOf: () => false,
    },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(code, ctx);
  const video = { tagName: "VIDEO" };
  return {
    clock,
    sent,
    setState: (next) => { state = next; },
    setHref: (href) => { ctx.location.href = href; },
    fire: (type, event) => (listeners[type] || []).forEach((fn) => fn(event)),
    states: () => sent.filter((message) => message.t === "presence-state"),
    toggleEnabled: (next) => { if (enabledListener) enabledListener({ enabled: { oldValue: undefined, newValue: { "youtube-music": next } } }, "local"); },
    video,
  };
}

const B = { title: "Beta", channel: "Artist", trackUrl: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
  mediaId: "bbbbbbbbbbb", pageUrl: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
  paused: false, position: 0, duration: 180, playbackRate: 1 };

test("an unchanged page-data event publishes nothing", () => {
  const h = harness();
  assert.equal(h.states().length, 1, "boot publishes once");
  h.fire("yt-page-data-updated", { type: "yt-page-data-updated" });
  h.fire("yt-page-data-updated", { type: "yt-page-data-updated" });
  assert.equal(h.states().length, 1, "the same sample is not published again");
});

test("one track change costs one card, not one per event", () => {
  const h = harness();
  h.setState(B);
  h.setHref("https://music.youtube.com/watch?v=bbbbbbbbbbb");
  h.fire("yt-navigate-finish", { type: "yt-navigate-finish" });
  h.fire("play", { type: "play", target: h.video });
  h.clock.advance(500);
  const cards = h.states();
  assert.equal(cards.length, 2, "boot plus one card for the new track");
  assert.equal(cards[1].state.title, "Beta");
});

test("a real change after the settle still publishes", () => {
  const h = harness();
  h.setState({ ...B, paused: true, position: 120 });
  h.setHref("https://music.youtube.com/watch?v=bbbbbbbbbbb");
  h.fire("yt-navigate-finish", { type: "yt-navigate-finish" });
  h.clock.advance(500);
  assert.equal(h.states().length, 2);
  h.fire("pause", { type: "pause", target: h.video });
  assert.equal(h.states().length, 3, "a pause on the new track still reports");
});

test("switching the source back on republishes an unchanged sample", () => {
  const h = harness();
  assert.equal(h.states().length, 1);
  h.toggleEnabled(false);
  h.toggleEnabled(true);
  assert.equal(h.states().length, 2, "the worker cleared the tab, so the card must return");
});
