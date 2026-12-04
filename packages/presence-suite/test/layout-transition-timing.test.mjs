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
const NOW = 1700000000000;
const ID = "aaaaaaaaaaa";

function add(map, type, fn) {
  (map[type] = map[type] || []).push(fn);
}

function page(options = {}) {
  const {
    title = "Song",
    id = ID,
    duration = 263,
    position = 72,
    progress = "bar",
    barDuration = duration,
    barPosition = position,
    miniDuration = duration,
    miniPosition = position,
    videoSrc = null,
    paused = false,
    sessionTitle = null,
    documentTitle = "YouTube Music"
  } = options;
  const src = videoSrc || "https://music.youtube.com/stream/" + id;
  let html = '<!doctype html><html><head><title>' + documentTitle + ' - YouTube Music</title></head><body>' +
    '<div id="movie_player"><video class="html5-main-video"></video></div>';
  if (progress === "bar" || progress === "both") html += '<div id="progress-bar"></div>';
  if (progress === "mini" || progress === "both") html += '<input class="ytMusicMiniPlayerProgressBar" type="range">';
  html += '<ytmusic-player-bar><div class="title"><a href="/watch?v=' + id + '">' + title + '</a></div>' +
    '<div class="byline ytmusic-player-bar"><a href="/channel/UCartist">Artist</a></div></ytmusic-player-bar>' +
    '</body></html>';
  const doc = createDocument(html);
  doc.readyState = "complete";
  doc.visibilityState = "visible";
  const video = doc.querySelector("#movie_player video");
  video.duration = duration;
  video.currentTime = position;
  video.paused = paused;
  video.playbackRate = 1;
  video.currentSrc = src;
  if (progress === "bar" || progress === "both") {
    const bar = doc.querySelector("#progress-bar");
    bar.setAttribute("aria-valuenow", String(barPosition));
    bar.setAttribute("aria-valuemax", String(barDuration));
  }
  if (progress === "mini" || progress === "both") {
    const mini = doc.querySelector("input.ytMusicMiniPlayerProgressBar");
    mini.value = String(miniPosition);
    mini.max = String(miniDuration);
  }
  return doc;
}

function harness(doc, href, sessionTitle = null) {
  const listeners = Object.create(null);
  const windowListeners = Object.create(null);
  const sent = [];
  const timers = [];
  let now = NOW;
  let tickFn = null;
  const nav = {
    mediaSession: {
      playbackState: "playing",
      metadata: sessionTitle ? { title: sessionTitle, artist: "Artist", album: null, artwork: null } : null,
    },
  };
  doc.addEventListener = (type, fn) => add(listeners, type, fn);
  const ctx = createContext({
    document: doc,
    window: { addEventListener: (type, fn) => add(windowListeners, type, fn) },
    location: { href },
    navigator: nav,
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
    setInterval: (fn) => { tickFn = fn; return 1; },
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
    navigate(nextDoc, nextHref, nextSessionTitle = null) {
      timers.length = 0;
      nav.mediaSession.metadata = nextSessionTitle
        ? { title: nextSessionTitle, artist: "Artist", album: null, artwork: null }
        : null;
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
        if (once) { once = false; return null; }
        return read(...args);
      };
    },
    tick() { if (tickFn) tickFn(); },
    activity: () => buildActivity(last().state, now),
  };
}

test("a collapsed DASH-grown total at a mid-song head withholds the timer", () => {
  const h = harness(page(), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page({ duration: 400, position: 72, progress: "mini" }), PLAYLIST);

  assert.equal(h.last().state.duration, null, "a grown total is not owned by a mid-song read");
  assert.equal(h.span(), null, "no wrong total is published for an unowned read");
});

test("an expanded DASH-grown total at a mid-song head withholds the timer", () => {
  const h = harness(page({ progress: "mini" }), PLAYLIST);
  assert.equal(h.span(), 263);

  h.navigate(page({ duration: 400, position: 72 }), WATCH);

  assert.equal(h.last().state.duration, null, "a grown total is not owned by a mid-song read");
  assert.equal(h.span(), null, "no wrong total is published for an unowned read");
});

test("a collapsed smaller total with headroom withholds the timer", () => {
  const h = harness(page(), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page({ duration: 200, position: 72, progress: "mini" }), PLAYLIST);

  assert.equal(h.last().state.duration, null, "a stale aria-valuemax cannot credit a mid-song total");
  assert.equal(h.span(), null, "no wrong total is published for an unowned read");
});

test("a reused media element with a changed total withholds the timer", () => {
  const h = harness(page(), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page({
    duration: 400,
    position: 72,
    progress: "mini",
    videoSrc: "https://music.youtube.com/stream/" + ID + "?reused=1",
  }), PLAYLIST);

  assert.ok(h.source(), "the new element is coherent");
  assert.equal(h.last().state.duration, null, "a source swap mid-song does not own a new total");
  assert.equal(h.span(), null, "no wrong total is published for an unowned read");
});

test("an owned near-zero total on the same song still publishes", () => {
  const h = harness(page(), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page({ duration: 180, position: 0, progress: "mini" }), PLAYLIST);

  assert.equal(h.last().state.duration, 180, "a fresh play owns the new total");
  assert.equal(h.span(), 180);
});

test("a MediaSession title variant for the same video keeps the timer", () => {
  const h = harness(page(), WATCH, "Song (Official Video)");
  assert.equal(h.span(), 263);
  assert.equal(h.last().state.title, "Song (Official Video)");

  h.navigate(page(), PLAYLIST);

  assert.equal(h.last().state.title, "Song", "the player-bar title is the collapsed source");
  assert.equal(h.last().state.duration, 263, "a title source swap is still the same song");
  assert.equal(h.span(), 263);
});

test("a changed title and total with a stale bar id borrows no timer", () => {
  const h = harness(page(), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page({
    title: "Different Song",
    duration: 180,
    position: 72,
    progress: "mini",
  }), PLAYLIST, "Different Song");

  assert.equal(h.last().state.duration, null, "a new song behind a stale link never gets the old total");
  assert.equal(h.span(), null);
});

test("a new song behind a stale bar link and identical title cannot borrow the credited total", () => {
  const h = harness(page(), WATCH);
  assert.equal(h.span(), 263);

  h.navigate(page({
    duration: 180,
    position: 40,
    barDuration: 180,
    barPosition: 40,
    videoSrc: "https://music.youtube.com/stream/aaaaaaaaaaa?newsong=1",
  }), PLAYLIST);

  assert.equal(h.last().state.duration, null, "a stale bar link cannot credit 263 to a 180-second song");
  assert.equal(h.span(), null, "no wrong timer for a new song behind the stale link");
});
test("a transient null during a same-song layout swap keeps the timer", () => {
  const h = harness(page({ progress: "mini" }), PLAYLIST);
  assert.equal(h.span(), 263);

  h.transientNullOnce();
  h.navigate(page(), WATCH);

  assert.equal(h.last().t, "presence-state");
  assert.equal(h.last().state.duration, 263);
  assert.equal(h.span(), 263);
  h.tick();
  assert.equal(h.span(), 263, "the next poll keeps the same credited total");
});
