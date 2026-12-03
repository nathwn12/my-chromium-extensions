import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { mock } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..", "..");
const workerPath = pathToFileURL(join(pkg, "background.js")).href;
const extractSource = readFileSync(join(pkg, "extract.js"), "utf8");
const { makeDocument, node } = await import("./helpers/fake-dom.mjs");
const worker = await import(workerPath);

function loadExtractor() {
  const context = createContext({});
  runInContext(extractSource, context, { filename: "extract.js" });
  return context.CrunchyrollExtract;
}

const api = loadExtractor();
const extract = api.extract;

function state(doc, navigator) {
  return JSON.parse(JSON.stringify(extract(doc, navigator)));
}

const TAB_URL = "https://www.crunchyroll.com/watch/G6VU774M5/the-beginning";

function makeChrome() {
  const posts = [];
  const storage = { enabled: true };
  let onMessage = null;
  let port = null;
  const makePort = () => {
    const listeners = { message: null, disconnect: null };
    return {
      listeners,
      onMessage: { addListener(fn) { listeners.message = fn; }, removeListener() {} },
      onDisconnect: { addListener(fn) { listeners.disconnect = fn; }, removeListener() {} },
      postMessage(message) { posts.push(message); },
      disconnect() {}
    };
  };
  const chrome = {
    runtime: { id: "test-extension-id", lastError: null, connectNative() { port = makePort(); return port; },
      onMessage: { addListener(fn) { onMessage = fn; } }, onInstalled: { addListener() {} } },
    storage: { local: { async get() { return { ...storage }; }, async set(v) { Object.assign(storage, v); }, async remove() {} },
      session: { async set() {} }, onChanged: { addListener() {} } },
    alarms: { create() {}, get(_n, cb) { if (typeof cb === "function") cb(undefined); return undefined; }, onAlarm: { addListener() {} } },
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } }
  };
  const report = (fields, tabId = 1, frameId = 0, url = TAB_URL) => {
    onMessage({ kind: "crp-state", series: "Frieren", episodeTitle: "The Beginning", seasonNumber: 1, episodeNumber: 5,
      duration: 1440, paused: false, hasVideo: true, visible: true, ...fields },
      { id: "test-extension-id", url, frameId, tab: { id: tabId, url: TAB_URL } });
  };
  const query = () => { let s = null; onMessage({ kind: "crp-get-status" }, {}, (r) => { s = r; }); return s; };
  return { chrome, posts, storage, report, query, get port() { return port; } };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("extract marks a stale episode URL as a mismatch and drops the button", () => {
  const { doc, navigator } = makeDocument({
    href: "https://www.crunchyroll.com/watch/GNEW1111/x",
    children: [
      node("script", { attrs: { type: "application/ld+json" },
        text: JSON.stringify({ "@type": "TVEpisode", name: "Ep", url: "https://www.crunchyroll.com/watch/GOLD2222/old" }) })
    ]
  });
  const result = state(doc, navigator);
  assert.equal(result.mediaId, "GNEW1111");
  assert.equal(result.mediaMismatch, true);
  assert.equal(result.episodeUrl, null);
  assert.equal(result.series, null);
});

test("extract keeps the URL when the location id matches", () => {
  const { doc, navigator } = makeDocument({
    href: "https://www.crunchyroll.com/watch/GNEW1111/x",
    children: [
      node("script", { attrs: { type: "application/ld+json" },
        text: JSON.stringify({ "@type": "TVEpisode", name: "Ep", url: "https://www.crunchyroll.com/watch/GNEW1111/x" }) })
    ]
  });
  const result = state(doc, navigator);
  assert.equal(result.mediaId, "GNEW1111");
  assert.equal(result.mediaMismatch, false);
  assert.equal(result.episodeUrl, "https://www.crunchyroll.com/watch/GNEW1111/x");
});

test("HOLD_TIMEOUT_MS is 3000 and episodeIdFromUrl parses the id", () => {
  assert.equal(worker.HOLD_TIMEOUT_MS, 3000);
  assert.equal(worker.episodeIdFromUrl("https://www.crunchyroll.com/watch/GABC123/x"), "GABC123");
  assert.equal(worker.episodeIdFromUrl("https://www.crunchyroll.com/series/x"), null);
});

test("hold expiry adopts the winner instead of clearing", () => {
  const EP = { A: { series: "Alpha Show" }, B: { series: "Beta Show" } };
  const urlFor = (id) => `https://www.crunchyroll.com/watch/G${id.toUpperCase()}000/${id.toLowerCase()}`;
  const entry = { tabId: 9, top: null, frames: {}, pageUrl: urlFor("a"), updatedAt: 0, rankAt: 0 };
  worker.mergeFrame(entry, { frameId: 0, series: EP.A.series, hasVideo: false, visible: true, mediaId: "GA000" }, 1000);
  worker.mergeFrame(entry, { frameId: 1, hasVideo: true, paused: false, position: 10, duration: 100, mediaId: "GA000" }, 1100);
  worker.mergeFrame(entry, { frameId: 0, series: EP.B.series, hasVideo: false, visible: true, mediaId: "GB000" }, 2000);
  assert.equal(worker.resolveTab(entry, 2100), null, "hold is active inside the deadline");
  worker.mergeFrame(entry, { frameId: 9, series: "Other Show", hasVideo: true, paused: false, position: 5, duration: 300, mediaId: "GB000" }, 2100);
  worker.mergeFrame(entry, { frameId: 0, series: EP.B.series, hasVideo: false, visible: true, mediaId: "GB000" }, 4900);
  const resolved = worker.resolveTab(entry, 5000);
  assert.ok(resolved, "a fresh reporter adopts the winner instead of clearing");
  assert.equal(resolved.series, EP.B.series);
  assert.equal(resolved.position, 5);

  const staleEntry = { tabId: 10, top: null, frames: {}, pageUrl: urlFor("a"), updatedAt: 0, rankAt: 0 };
  worker.mergeFrame(staleEntry, { frameId: 0, series: EP.A.series, hasVideo: false, visible: true, mediaId: "GA000" }, 1000);
  worker.mergeFrame(staleEntry, { frameId: 1, hasVideo: true, paused: false, position: 10, duration: 100, mediaId: "GA000" }, 1100);
  worker.mergeFrame(staleEntry, { frameId: 0, series: EP.B.series, hasVideo: false, visible: true, mediaId: "GB000" }, 2000);
  worker.mergeFrame(staleEntry, { frameId: 9, series: "Other Show", hasVideo: true, paused: false, position: 5, duration: 300, mediaId: "GB000" }, 2100);
  const frozen = worker.resolveTab(staleEntry, 5100);
  assert.equal(frozen, null, "a stale reporter freezes instead of guessing");
  assert.equal(staleEntry.videoFrameId, undefined, "videoFrameId cleared so no mixed card is built");
});

test("two identity frames yield exactly one card", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const harness = makeChrome();
    globalThis.chrome = harness.chrome;
    await import(`${workerPath}?two=${Date.now()}`);
    await settle();
    harness.port.listeners.message({ t: "status", state: "connected", appName: "Discord" });
    await settle();
    const topUrl = TAB_URL;
    harness.report({ series: "Top Show", episodeTitle: "Top Ep", hasVideo: true, position: 10, duration: 100, mediaId: "G6VU774M5" }, 1, 0, topUrl);
    mock.timers.tick(1000);
    await settle();
    const subUrl = "https://www.crunchyroll.com/watch/GZZZ9999/other";
    harness.report({ series: "Other Show", episodeTitle: "Other Ep", hasVideo: true, position: 50, duration: 200, mediaId: "GZZZ9999" }, 1, 5, subUrl);
    mock.timers.tick(1000);
    await settle();
    const posted = harness.posts.filter((p) => p.t === "activity");
    assert.equal(posted.some((p) => p.activity && p.activity.details === "Other Show"), false, "the losing reporter never publishes");
    const last = posted.at(-1).activity;
    assert.equal(last.details, "Top Show", "the winning reporter owns the card");
  } finally {
    mock.timers.reset();
    delete globalThis.chrome;
  }
});

test("mismatched-id state is not published", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const harness = makeChrome();
    globalThis.chrome = harness.chrome;
    await import(`${workerPath}?mismatch=${Date.now()}`);
    await settle();
    harness.port.listeners.message({ t: "status", state: "connected", appName: "Discord" });
    await settle();
    harness.report({ series: "Frieren", episodeTitle: "The Beginning", position: 10, paused: false, mediaId: "G6VU774M5" });
    mock.timers.tick(1000);
    await settle();
    const status = harness.query();
    assert.ok(status.lastActivity, "the matching id publishes a card");
    assert.equal(status.lastActivity.details, "Frieren");
    harness.report({ series: "Stale Show", episodeTitle: "Stale Ep", position: 900, paused: false, mediaId: "GDEAD0000" });
    mock.timers.tick(1000);
    await settle();
    assert.equal(harness.query().lastActivity.details, "Frieren", "a mismatched media id never replaces the card's identity");
    assert.equal(harness.posts.filter((p) => p.t === "activity" && p.activity && p.activity.details === "Stale Show").length, 0, "the stale episode never publishes");
    harness.report({ series: "Stale Show", episodeTitle: "Stale Ep", position: 950, paused: false, mediaMismatch: true });
    mock.timers.tick(1000);
    await settle();
    assert.equal(harness.query().lastActivity.details, "Frieren", "a mediaMismatch flag is also ignored");
  } finally {
    mock.timers.reset();
    delete globalThis.chrome;
  }
});