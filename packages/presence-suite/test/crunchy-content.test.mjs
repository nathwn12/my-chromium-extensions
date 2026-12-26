import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const SOURCE = readFileSync(fileURLToPath(new URL("../sources/crunchy/content.js", import.meta.url)), "utf8");

function boot({ isTop = true, withRaf = true, invalidated = false } = {}) {
  const messages = [];
  let sendAttempts = 0;
  const windowHandlers = {};
  const documentHandlers = {};
  const intervals = [];
  const timeouts = [];
  const rafs = [];
  const queryCalls = { video: 0 };
  let nextId = 1;
  let video = null;

  const win = {
    addEventListener(name, fn) {
      (windowHandlers[name] ||= []).push(fn);
    },
    top: null,
  };
  win.top = isTop ? win : { otherFrame: true };

  const doc = {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: {},
    querySelector(selector) {
      if (selector === "video") {
        queryCalls.video += 1;
        return video;
      }
      if (selector === "#player-container") return { node: "player-container" };
      return null;
    },
    addEventListener(name, fn) {
      (documentHandlers[name] ||= []).push(fn);
    },
  };

  const chrome = {
    runtime: {
      id: invalidated ? undefined : "ext-id",
      lastError: undefined,
      sendMessage(message, callback) {
        sendAttempts += 1;
        if (invalidated || !chrome.runtime.id) throw new Error("Extension context invalidated.");
        messages.push({ ...message });
        if (typeof callback === "function") callback();
      },
    },
    storage: {
      local: { get(keys, callback) { if (typeof callback === "function") callback({}); } },
      onChanged: { addListener() {} },
    },
  };

  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      MutationObserver.instances.push(this);
    }
    observe() { this.observed = true; }
    disconnect() { this.disconnected = true; }
  }
  MutationObserver.instances = [];

  const sandbox = {
    console,
    location: { href: "https://www.crunchyroll.com/watch/G6VU774M5/episode" },
    navigator: {},
    document: doc,
    window: win,
    chrome,
    MutationObserver,
    setInterval(fn, ms) {
      const entry = { id: nextId++, fn, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval(id) {
      const entry = intervals.find((item) => item.id === id);
      if (entry) entry.cleared = true;
    },
    setTimeout(fn, ms) {
      const entry = { id: nextId++, fn, ms, cleared: false };
      timeouts.push(entry);
      return entry.id;
    },
    clearTimeout(id) {
      const entry = timeouts.find((item) => item.id === id);
      if (entry) entry.cleared = true;
    },
    CrunchyrollExtract: {
      extract() {
        return { hasVideo: Boolean(video), series: "Series", episodeTitle: "Episode" };
      },
    },
  };
  if (withRaf) {
    sandbox.requestAnimationFrame = (fn) => { rafs.push(fn); return rafs.length; };
  }

  vm.runInNewContext(SOURCE, sandbox, { filename: "content.js" });

  const fireWindow = (name) => { for (const fn of windowHandlers[name] || []) fn({}); };
  const fireMedia = (name) => {
    for (const fn of documentHandlers[name] || []) fn({ target: { tagName: "VIDEO" } });
  };
  const mutate = (count = 1) => {
    for (let i = 0; i < count; i += 1) MutationObserver.instances[0].callback([], {});
  };
  const flushRafs = () => {
    const queued = rafs.splice(0);
    for (const fn of queued) fn();
    return queued.length;
  };
  const flushTimeouts = (ms = 0) => {
    const queued = timeouts.filter((entry) => entry.ms === ms && !entry.cleared && !entry.fired);
    for (const entry of queued) { entry.fired = true; entry.fn(); }
    return queued.length;
  };
  const setVideo = (next) => { video = next; return next; };
  const makeVideo = () => ({ tagName: "VIDEO", paused: true, playbackRate: 1, duration: 100, currentTime: 0 });

  return {
    messages, intervals, timeouts, rafs, queryCalls, MutationObserver, chrome,
    sendAttempts: () => sendAttempts,
    fireWindow, fireMedia, mutate, flushRafs, flushTimeouts, setVideo, makeVideo,
  };
}

test("pagehide scopes the gone message to the frame that is unloading", () => {
  const child = boot({ isTop: false });
  child.messages.length = 0;
  child.fireWindow("pagehide");
  assert.deepEqual(child.messages, [
    { t: "presence-gone", source: "crunchy", scope: "frame" },
  ]);

  const top = boot({ isTop: true });
  top.messages.length = 0;
  top.fireWindow("pagehide");
  assert.deepEqual(top.messages, [
    { t: "presence-gone", source: "crunchy", scope: "tab" },
  ]);
});

test("seeking is silent; seeked reports once", () => {
  const h = boot();
  h.setVideo(h.makeVideo());
  h.messages.length = 0;
  h.fireMedia("seeking");
  assert.equal(h.messages.length, 0, "seeking must not report");
  h.fireMedia("seeked");
  assert.equal(h.messages.filter((m) => m.t === "presence-state").length, 1);
});

test("a tick without a video keeps the interval alive; a later tick reports", () => {
  const h = boot();
  assert.equal(h.intervals.length, 1);
  h.messages.length = 0;

  h.intervals[0].fn();
  assert.equal(h.intervals[0].cleared, false, "tick must not stop the poll");
  assert.equal(h.messages.length, 0);

  h.setVideo(h.makeVideo());
  h.intervals[0].fn();
  assert.equal(h.messages.filter((m) => m.t === "presence-state").length, 1);
});

test("continuous player mutations coalesce into one observer body per 250ms", () => {
  const h = boot();
  const before = h.queryCalls.video;
  h.mutate(5);
  const pending = h.timeouts.filter((entry) => !entry.cleared && !entry.fired);
  assert.equal(pending.length, 1, "five mutations schedule one flush, not five");
  assert.ok(pending[0].ms >= 250, "the flush is throttled to at least 250ms");
  assert.equal(h.flushTimeouts(pending[0].ms), 1);
  assert.equal(h.queryCalls.video - before, 1, "one observer body ran");

  h.mutate(5);
  assert.equal(h.timeouts.filter((entry) => !entry.cleared && !entry.fired).length, 1, "still one flush");

  h.fireWindow("pagehide");
  h.messages.length = 0;
  h.setVideo(h.makeVideo());
  h.mutate(1);
  h.flushTimeouts(250);
  assert.equal(h.intervals.filter((entry) => !entry.cleared).length, 1, "poll restarted");
  assert.equal(h.messages.filter((m) => m.t === "presence-state").length, 1, "video change reported");

  const beforeQuiet = h.messages.length;
  h.flushTimeouts(250);
  assert.equal(h.messages.length - beforeQuiet, 0, "an unchanged URL and video publish nothing");
});

test("an orphaned extension context stops polling and observing with no further sends", () => {
  const h = boot({ invalidated: true });
  assert.ok(h.sendAttempts() >= 1, "the boot send detected the invalidated context");
  assert.equal(h.intervals.filter((entry) => !entry.cleared).length, 0, "no poll left running");
  assert.equal(h.MutationObserver.instances[0].disconnected, true, "observer disconnected");
  assert.equal(h.timeouts.filter((entry) => !entry.cleared && !entry.fired).length, 0, "no observer flush pending");

  const before = h.sendAttempts();
  h.mutate(2);
  h.flushTimeouts(250);
  h.fireMedia("play");
  h.fireWindow("pageshow");
  h.fireWindow("pagehide");
  assert.equal(h.sendAttempts(), before, "no further sendMessage attempts");
  assert.equal(h.messages.length, 0, "no messages delivered");

  const live = boot();
  assert.equal(live.intervals.filter((entry) => !entry.cleared).length, 1, "poll is live before invalidation");
  live.chrome.runtime.id = undefined;
  live.setVideo(live.makeVideo());
  live.intervals[0].fn();
  assert.equal(live.intervals[0].cleared, true, "poll stopped when runtime.id disappeared");
  assert.equal(live.MutationObserver.instances[0].disconnected, true, "observer disconnected");
  const liveAttempts = live.sendAttempts();
  live.intervals[0].fn();
  live.mutate(2);
  live.flushTimeouts(250);
  live.fireMedia("play");
  live.fireWindow("pageshow");
  live.fireWindow("pagehide");
  assert.equal(live.sendAttempts(), liveAttempts, "no further sendMessage attempts after orphaning");
});
