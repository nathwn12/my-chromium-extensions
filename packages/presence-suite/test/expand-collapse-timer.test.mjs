import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildActivity } from "../activity.js";
import { createDocument } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const extractCode = readFileSync(join(dir, "extract-youtube.js"), "utf8");
const contentCode = readFileSync(join(dir, "content.js"), "utf8");
const PLAYLIST = "https://music.youtube.com/playlist?list=PL123";
const WATCH = "https://music.youtube.com/watch?v=aaaaaaaaaaa";
const OTHER = "https://music.youtube.com/watch?v=bbbbbbbbbbb";
const NOW = 1700000000000;

function add(map, type, fn) {
  (map[type] = map[type] || []).push(fn);
}

function page(title, id, duration, position) {
  const doc = createDocument('<!doctype html><html><head><title>' + title + ' - YouTube Music</title></head><body>' +
    '<div id="movie_player"><video class="html5-main-video"></video></div>' +
    '<div id="progress-bar"></div>' +
    '<ytmusic-player-bar><div class="title"><a href="/watch?v=' + id + '">' + title + '</a></div>' +
    '<div class="byline ytmusic-player-bar"><a href="/channel/UCartist">Artist</a></div></ytmusic-player-bar>' +
    '</body></html>');
  doc.readyState = "complete";
  doc.visibilityState = "visible";
  const video = doc.querySelector("#movie_player video");
  video.duration = duration;
  video.currentTime = position;
  video.paused = false;
  video.playbackRate = 1;
  video.currentSrc = "https://music.youtube.com/stream/" + id;
  const bar = doc.querySelector("#progress-bar");
  bar.setAttribute("aria-valuenow", String(position));
  bar.setAttribute("aria-valuemax", String(duration));
  return doc;
}

function pausedPage(title, id, duration, position) {
  const doc = page(title, id, duration, position);
  doc.querySelector("#movie_player video").paused = true;
  return doc;
}

function harness(doc, href) {
  const listeners = Object.create(null);
  const windowListeners = Object.create(null);
  const sent = [];
  const timers = [];
  let now = NOW;
  doc.addEventListener = (type, fn) => add(listeners, type, fn);
  const ctx = createContext({
    document: doc,
    window: { addEventListener: (type, fn) => add(windowListeners, type, fn) },
    location: { href },
    navigator: { mediaSession: { playbackState: "playing", metadata: null } },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (message, cb) => { sent.push(message); if (cb) cb(); },
      },
      storage: {
        local: { get: (_keys, cb) => cb({ enabled: { "youtube-music": true } }) },
        onChanged: { addListener() {} },
      },
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite,
    Date: { now: () => now },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(extractCode, ctx);
  runInContext(contentCode, ctx);
  const last = () => sent.at(-1);
  const span = () => {
    const activity = buildActivity(last().state, now);
    return activity?.timestamps ? activity.timestamps.end - activity.timestamps.start : null;
  };
  return {
    sent, last, span,
    source: () => ctx.YoutubeExtract.mediaSourceOf(),
    agrees: () => ctx.YoutubeExtract.clockAgreesOf(),
    navigate(nextDoc, nextHref) {
      timers.length = 0;
      nextDoc.addEventListener = (type, fn) => add(listeners, type, fn);
      ctx.document = nextDoc;
      ctx.location.href = nextHref;
      for (const fn of windowListeners.popstate || []) fn({ type: "popstate" });
      for (const fn of timers.splice(0)) fn();
    },
    transientNullOnce() {
      const read = ctx.YoutubeExtract.read;
      let once = true;
      ctx.YoutubeExtract.read = (...args) => {
        if (once) {
          once = false;
          return null;
        }
        return read(...args);
      };
    },
    seek(nextPosition) {
      const bar = ctx.document.querySelector("#progress-bar");
      bar.setAttribute("aria-valuenow", String(nextPosition));
      const video = ctx.document.querySelector("#movie_player video");
      video.currentTime = nextPosition;
      timers.length = 0;
      for (const fn of listeners.seeked || []) fn({ type: "seeked", target: video });
    },
    pause() {
      const video = ctx.document.querySelector("#movie_player video");
      video.paused = true;
      for (const fn of listeners.pause || []) fn({ type: "pause", target: video });
    },
    resume(position) {
      const video = ctx.document.querySelector("#movie_player video");
      video.paused = false;
      if (typeof position === "number") {
        video.currentTime = position;
        ctx.document.querySelector("#progress-bar").setAttribute("aria-valuenow", String(position));
      }
      for (const fn of listeners.play || []) fn({ type: "play", target: video });
    },
    activity: () => buildActivity(last().state, now),
  };
}

test("expanding a playlist player to the same watch page keeps the timer", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);
  assert.equal(h.sent.length, 1);
  assert.equal(h.span(), 263);
  assert.ok(h.source(), "the read owns a coherent media source");

  h.navigate(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);

  assert.equal(h.last().t, "presence-state");
  assert.equal(h.last().state.mediaId, "aaaaaaaaaaa");
  assert.equal(h.last().state.duration, 263);
  assert.equal(h.span(), 263, "the same song keeps its RPC timer across the URL change");

  h.seek(120);
  assert.equal(h.last().state.position, 120, "a seek on the expanded page still re-anchors");
  assert.equal(h.span(), 263, "the seek keeps the credited total");
});

test("collapsing the same watch page back to the playlist keeps the timer", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);

  assert.equal(h.last().state.mediaId, null);
  assert.equal(h.last().state.duration, 263);
  assert.equal(h.span(), 263, "the same song keeps its RPC timer when the page id disappears");
});

test("a transient null read during the same-song URL change keeps the timer", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);
  assert.equal(h.span(), 263);

  h.transientNullOnce();
  h.navigate(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);

  assert.equal(h.last().t, "presence-state");
  assert.equal(h.span(), 263, "the blank read does not drop the same song's total");
});

test("a different song with the same title and total still withholds the old timer", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page("Song", "bbbbbbbbbbb", 263, 5), OTHER);

  assert.equal(h.span(), null, "an uncredited new song never borrows the previous total");
  assert.equal(h.last().state.duration, null);
});

test("a different owned song with a new total publishes its own timer", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page("Song", "bbbbbbbbbbb", 180, 0), OTHER);

  assert.equal(h.span(), 180, "near-zero evidence owns the new song's total");
  assert.equal(h.last().state.mediaId, "bbbbbbbbbbb");
});

test("a transient page-id mismatch does not destroy the song timer", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page("Song", "aaaaaaaaaaa", 263, 72), OTHER);
  assert.equal(h.span(), null, "a mismatched page id borrows nothing");

  h.navigate(page("Song", "aaaaaaaaaaa", 263, 73), WATCH);
  assert.equal(h.span(), 263, "the credited total returns with the matching page id");
  assert.ok(h.last().state.position > 0, "the held read keeps a running playhead");
});
test("pausing across expansion keeps the credited total for the resumed watch page", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);
  assert.equal(h.span(), 263);

  h.pause();
  assert.equal(h.last().state.paused, true);
  assert.equal(h.span(), null, "a paused tab publishes no timer");
  assert.equal(h.last().state.duration, 263, "the pause keeps the same song's total");

  h.navigate(pausedPage("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.last().state.paused, true);
  assert.equal(h.last().state.duration, 263, "the expanded page still credits the song");

  h.resume(72);
  assert.equal(h.last().state.paused, false);
  assert.equal(h.span(), 263, "resume restores the same track length");
  assert.equal(Math.floor(NOW / 1000) - h.activity().timestamps.start, 72, "resume re-anchors at the paused playhead");
});

test("pausing across collapse keeps the credited total for the resumed playlist page", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.span(), 263);

  h.pause();
  assert.equal(h.last().state.paused, true);
  assert.equal(h.last().state.duration, 263);
  assert.equal(h.span(), null);

  h.navigate(pausedPage("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);
  assert.equal(h.last().state.paused, true);
  assert.equal(h.last().state.duration, 263, "the collapsed page still credits the song");

  h.resume(72);
  assert.equal(h.last().state.paused, false);
  assert.equal(h.span(), 263, "resume keeps the timer across the lost page id");
  assert.equal(Math.floor(NOW / 1000) - h.activity().timestamps.start, 72);
});

test("a pause after expansion drops the timer and the resume restores the same span", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);
  h.navigate(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  assert.equal(h.span(), 263);

  h.pause();
  assert.equal(h.last().state.paused, true);
  assert.equal(h.span(), null, "no timer on the wire while paused");
  assert.equal(h.last().state.duration, 263, "the credited total survives the pause");

  h.resume(100);
  assert.equal(h.span(), 263, "resume keeps the full track length");
  assert.equal(Math.floor(NOW / 1000) - h.activity().timestamps.start, 100, "the new timer starts at the resumed playhead");
});

test("a pause after collapse drops the timer and the resume restores the same span", () => {
  const h = harness(page("Song", "aaaaaaaaaaa", 263, 72), WATCH);
  h.navigate(page("Song", "aaaaaaaaaaa", 263, 72), PLAYLIST);
  assert.equal(h.span(), 263);

  h.pause();
  assert.equal(h.last().state.paused, true);
  assert.equal(h.span(), null);
  assert.equal(h.last().state.duration, 263);

  h.resume(100);
  assert.equal(h.span(), 263);
  assert.equal(Math.floor(NOW / 1000) - h.activity().timestamps.start, 100);
});
