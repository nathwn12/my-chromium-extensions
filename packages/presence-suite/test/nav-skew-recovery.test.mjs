// Three recovery windows the navigation dedupe must not widen:
//  1. a read that names the new URL's video while the player bar still names
//     the old song must never become the cached snapshot the poll re-uses;
//  2. a page-data event that only fills metadata (artist, album, art) is a
//     change and must publish once;
//  3. a paused scrub whose seeked event was swallowed must reach the card
//     from the poll, without a full read per tick.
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

const A = {
  title: "Alpha", channel: "Artist", trackUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
  mediaId: "aaaaaaaaaaa", pageUrl: "https://music.youtube.com/watch?v=aaaaaaaaaaa",
  album: null, artworkUrl: null, artistUrl: null, albumUrl: null, views: null,
  paused: false, position: 10, duration: 200, playbackRate: 1,
};
const B = {
  ...A, title: "Beta", trackUrl: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
  mediaId: "bbbbbbbbbbb", pageUrl: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
  position: 0, duration: 180,
};

function harness(initial) {
  const clock = timers();
  const listeners = Object.create(null);
  const windowListeners = Object.create(null);
  const sent = [];
  let state = initial;
  let fullReads = 0;
  let timingReads = 0;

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
      onChanged: { addListener: () => {} },
    },
  };
  const ctx = createContext({
    document: doc,
    window: win,
    chrome,
    navigator: {},
    location: { href: state.pageUrl },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite, URL,
    Date: { now: () => clock.now() },
    YoutubeExtract: {
      read: () => { fullReads += 1; return { ...state }; },
      readTiming: () => {
        timingReads += 1;
        return { duration: state.duration, position: state.position, paused: state.paused, playbackRate: state.playbackRate };
      },
      sourceForLocation: () => "youtube-music",
      mediaSourceOf: () => null,
      clockAgreesOf: () => false,
    },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(code, ctx);
  return {
    clock,
    sent,
    setState: (next) => { state = next; ctx.location.href = next.pageUrl; },
    setHref: (href) => { ctx.location.href = href; },
    fire: (type, event) => (listeners[type] || []).forEach((fn) => fn(event)),
    states: () => sent.filter((message) => message.t === "presence-state"),
    fullReads: () => fullReads,
    timingReads: () => timingReads,
    video: { tagName: "VIDEO" },
  };
}

test("a stale bar read never becomes the snapshot the poll re-uses", () => {
  const h = harness(A);
  assert.equal(h.states().length, 1, "boot publishes Alpha");

  // The URL moves to Beta while the player bar still names Alpha.
  h.setHref(B.pageUrl);
  h.setState({ ...A, mediaId: "bbbbbbbbbbb", duration: null, position: null });
  h.fire("yt-navigate-finish", { type: "yt-navigate-finish" });
  h.clock.advance(250);

  // The bar catches up: the play event publishes the real Beta sample.
  h.setState(B);
  h.fire("play", { type: "play", target: h.video });
  const afterPlay = h.states().length;
  assert.equal(h.states().at(-1).state.title, "Beta");

  // The next poll must not walk the cache back to the stale title.
  h.clock.advance(1000);
  assert.equal(h.states().length, afterPlay, "the poll adds nothing after the real sample");
  assert.equal(h.states().at(-1).state.title, "Beta", "the card never returns to the stale title");
});

test("a coherent bar sample keeps the poll on the cached timing read", () => {
  const h = harness(A);
  assert.equal(h.fullReads(), 1, "boot reads the page once");
  h.setState({ ...A, position: 13 });
  h.clock.advance(3000);
  assert.equal(h.fullReads(), 1, "steady ticks never re-walk the player bar");
  assert.ok(h.timingReads() >= 2, "the cheap timing read does the work instead");
});

test("a metadata-only page-data update publishes once", () => {
  const h = harness({ ...A, channel: null });
  assert.equal(h.states().length, 1, "boot publishes the title alone");

  h.setState({ ...A, channel: "Real Artist", artworkUrl: "https://lh3.googleusercontent.com/x=w544" });
  h.fire("yt-page-data-updated", { type: "yt-page-data-updated" });
  assert.equal(h.states().length, 2, "the artist and art reach the card");
  assert.equal(h.states().at(-1).state.channel, "Real Artist");

  h.fire("yt-page-data-updated", { type: "yt-page-data-updated" });
  assert.equal(h.states().length, 2, "a repeat of the same metadata is not re-sent");
});

test("a paused scrub with no seeked event still reaches the card", () => {
  const h = harness(A);
  h.setState({ ...A, paused: true });
  h.fire("pause", { type: "pause", target: h.video });
  const afterPause = h.states().length;
  assert.equal(h.states().at(-1).state.position, 10, "the pause keeps the sampled playhead");

  // The user scrubs while paused and the seeked event never arrives.
  h.setState({ ...A, paused: true, position: 120 });
  h.clock.advance(1000);
  assert.equal(h.states().length, afterPause + 1, "the poll publishes the new playhead");
  assert.equal(h.states().at(-1).state.position, 120);

  // The same scrub signalled only by a page-data event must publish too.
  const afterPoll = h.states().length;
  h.setState({ ...A, paused: true, position: 30 });
  h.fire("yt-page-data-updated", { type: "yt-page-data-updated" });
  assert.equal(h.states().length, afterPoll + 1, "the event publishes the second playhead");
  assert.equal(h.states().at(-1).state.position, 30);
});
