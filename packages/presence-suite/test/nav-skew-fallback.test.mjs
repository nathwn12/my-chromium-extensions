// Real extractor, real content script: a page with no player bar falls back to
// document.title, and that fallback synthesises the track link from the page
// URL, so the read is self-consistent (link id === media id) yet still names a
// song the page no longer shows. It must not become the snapshot the poll
// re-uses after the real bar arrives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDocument } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const extractCode = readFileSync(join(dir, "extract-youtube.js"), "utf8");
const contentCode = readFileSync(join(dir, "content.js"), "utf8");
const NEW_URL = "https://music.youtube.com/watch?v=bbbbbbbbbbb";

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

function barHtml() {
  return `<ytmusic-player-bar>
  <div class="middle-controls">
    <div class="title"><a href="/watch?v=bbbbbbbbbbb">Beta</a></div>
    <div class="subtitle byline ytmusic-player-bar"><a href="/channel/UC2">Artist2</a></div>
  </div>
  <div class="time">0:00 / 3:00</div>
  <img src="https://lh3.googleusercontent.com/bbbbbbbbbbb=w544">
</ytmusic-player-bar>`;
}

function boot() {
  const clock = timers();
  const doc = createDocument(
    `<!doctype html><html><head><title>Alpha - YouTube Music</title></head><body>
<div id="movie_player"></div></body></html>`
  );
  const listeners = Object.create(null);
  const sent = [];
  doc.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  doc.removeEventListener = () => {};
  doc.readyState = "complete";
  doc.visibilityState = "visible";

  const ctx = createContext({
    document: doc,
    window: { addEventListener: (type, fn) => { (listeners["win:" + type] = listeners["win:" + type] || []).push(fn); } },
    chrome: {
      runtime: { lastError: null, sendMessage: (message, cb) => { sent.push(JSON.parse(JSON.stringify(message))); if (cb) cb(); } },
      storage: {
        local: { get: (_keys, cb) => cb({ enabled: { "youtube-music": true } }) },
        onChanged: { addListener: () => {} },
      },
    },
    navigator: {},
    location: { href: NEW_URL },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite, URL,
    Date: { now: () => 1728000000000 + 1 },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(extractCode, ctx);
  runInContext(contentCode, ctx);

  const fire = (type, event) => (listeners[type] || []).forEach((fn) => fn(event));
  return {
    clock, doc, sent, fire,
    states: () => sent.filter((message) => message.t === "presence-state"),
    addBar() {
      const bar = createDocument(barHtml()).querySelector("ytmusic-player-bar");
      doc.body.append(bar);
      const holder = doc.querySelector("#movie_player");
      const video = doc.createElement("video");
      video.setAttribute("class", "html5-main-video");
      Object.assign(video, {
        duration: 180, currentTime: 0, paused: false, playbackRate: 1,
        currentSrc: "https://rr1.googlevideo.com/bbbbbbbbbbb",
      });
      holder.append(video);
      return video;
    },
  };
}

test("a document-title fallback read is not the snapshot the poll re-uses", () => {
  const h = boot();
  assert.equal(h.states().length, 1, "the fallback page publishes once");
  assert.equal(h.states().at(-1).state.title, "Alpha");

  const video = h.addBar();
  h.fire("play", { type: "play", target: video });
  const afterPlay = h.states().length;
  assert.equal(h.states().at(-1).state.title, "Beta", "the real bar publishes Beta");

  h.clock.advance(6000);
  assert.equal(h.states().length, afterPlay, "six poll ticks do not re-publish the fallback title");
  assert.equal(h.states().at(-1).state.title, "Beta", "the last wire state stays Beta");
});
