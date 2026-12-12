// A page whose only "title" is the site label is not a track. YouTube Music
// serves Home, Search and Explore on the same host as the player, so the
// document-title fallback must not invent a "YouTube Music" song: in Minimal
// clock mode the worker keeps a paused entry, and that pseudo-track becomes a
// visible card while the user only browses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDocument } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const extractCode = readFileSync(join(dir, "extract-youtube.js"), "utf8");

function load(doc, href) {
  const ctx = createContext({
    document: doc,
    navigator: {},
    location: { href },
    console, JSON, Math, String, Number, Boolean, Object, Array, isFinite, URL,
  });
  runInContext(extractCode, ctx);
  return ctx.YoutubeExtract;
}

const WATCH = "https://music.youtube.com/watch?v=aaaaaaaaaaa";

function barHtml({ title = "Alpha", vid = "aaaaaaaaaaa", channel = "Artist", time = "0:10 / 3:20" } = {}) {
  return `<ytmusic-player-bar>
  <div class="middle-controls">
    <div class="title"><a href="/watch?v=${vid}">${title}</a></div>
    <div class="subtitle byline ytmusic-player-bar"><a href="/channel/UC1">${channel}</a></div>
  </div>
  <div class="time">${time}</div>
  <img src="https://lh3.googleusercontent.com/${vid}=w544-h544-l90-rj">
</ytmusic-player-bar>`;
}

function watchPage(markup) {
  const doc = createDocument(
    `<!doctype html><html><head><title>Alpha - YouTube Music</title></head><body>
${markup}
<div id="movie_player"><video class="html5-main-video"></video></div>
</body></html>`
  );
  Object.assign(doc.querySelector("video"), {
    duration: 200, currentTime: 10, paused: false, playbackRate: 1,
    currentSrc: "https://rr1.googlevideo.com/aaaaaaaaaaa",
  });
  return doc;
}

test("a browse page whose only title is the site label reads as no track", () => {
  const doc = createDocument(
    `<!doctype html><html><head><title>YouTube Music</title></head><body>
<ytmusic-app><ytmusic-browse-response><div id="contents">Home</div></ytmusic-browse-response></ytmusic-app>
</body></html>`
  );
  const extract = load(doc, "https://music.youtube.com/");
  assert.equal(extract.read(doc, {}, { href: "https://music.youtube.com/" }), null);
});

test("a real watch page still reads its track", () => {
  const doc = watchPage(barHtml());
  const extract = load(doc, WATCH);
  const state = extract.read(doc, {}, { href: WATCH });
  assert.ok(state, "the player bar still names the track");
  assert.equal(state.title, "Alpha");
  assert.equal(state.duration, 200);
});

test("a real track titled like the site label still reads", () => {
  const doc = watchPage(barHtml({ title: "YouTube Music" }));
  const extract = load(doc, WATCH);
  const state = extract.read(doc, {}, { href: WATCH });
  assert.ok(state, "the player bar outranks the document title");
  assert.equal(state.title, "YouTube Music");
});
