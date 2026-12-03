import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const base = join(here, "..", "..");
const workerUrl = pathToFileURL(join(base, "background.js")).href;
const bgSource = readFileSync(join(base, "background.js"), "utf8");
const contentSource = readFileSync(join(base, "content.js"), "utf8");
const worker = await import(workerUrl);
const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const TAB_URL = "https://www.crunchyroll.com/watch/G6VU774M5/the-beginning";

let bootSeq = 0;

function bootWorker({ session = {}, onPost = null } = {}) {
  const listeners = {};
  const posts = [];
  const storage = { enabled: true };
  let port = null;

  const makePort = () => {
    const fresh = {
      onMessage: {
        addListener(fn) { fresh.messageListener = fn; },
        removeListener() {},
      },
      onDisconnect: {
        addListener(fn) { fresh.disconnectListener = fn; },
        removeListener() {},
      },
      postMessage(message) {
        posts.push(message);
        if (onPost) onPost(message, fresh);
      },
      disconnect() { fresh.disconnected = true; },
    };
    return fresh;
  };

  const chrome = {
    runtime: {
      id: "hardening-extension-id",
      lastError: null,
      connectNative() { port = makePort(); return port; },
      onMessage: { addListener(fn) { listeners.message = fn; } },
      onInstalled: { addListener() {} },
      onStartup: { addListener(fn) { listeners.startup = fn; } },
      openOptionsPage() {},
    },
    storage: {
      local: {
        get: async () => ({ ...storage }),
        set: async (values) => { Object.assign(storage, values); },
      },
      session: {
        get: async () => ({ ...session }),
        set: async () => {},
      },
      onChanged: { addListener(fn) { listeners.changed = fn; } },
    },
    alarms: {
      create() {},
      get() { return undefined; },
      onAlarm: { addListener(fn) { listeners.alarm = fn; } },
    },
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
    },
  };

  const query = () => {
    let status = null;
    listeners.message({ kind: "crp-get-status" }, {}, (response) => { status = response; });
    return status;
  };

  return {
    chrome,
    posts,
    listeners,
    query,
    get port() { return port; },
    load() { return import(`${workerUrl}?hardening=${++bootSeq}`); },
    cleanup() { delete globalThis.chrome; },
  };
}

test("H1: hydrated tabs resolve for the restored TTL and a live report clears restored", async () => {
  const now = Date.now();
  const entry = {
    tabId: 7,
    top: null,
    frames: {},
    pageUrl: TAB_URL,
    updatedAt: now,
    rankAt: now,
  };
  worker.mergeFrame(
    entry,
    {
      frameId: 0, series: "Restored Series", episodeTitle: "Restored Episode",
      hasVideo: true, paused: false, position: 10, duration: 1440,
      visible: true, signals: ["video"], receivedAt: now,
    },
    now
  );
  const session = { crpTabs: { "7": { entry, at: now } } };
  const harness = bootWorker({ session });
  globalThis.chrome = harness.chrome;
  try {
    await harness.load();
    await tick();
    let response = null;
    harness.listeners.message({ kind: "crp-test-presence" }, {}, (value) => { response = value; });
    assert.equal(response.activity?.details, "Restored Series", "restored entry resolves instead of the sample card");

    assert.match(bgSource, /RESTORED_TTL_MS = 5 \* 60 \* 1000/);
    assert.match(bgSource, /entry\.restoredAt = Date\.now\(\)/);
    assert.match(bgSource, /now - entry\.restoredAt >= RESTORED_TTL_MS/);
    assert.match(bgSource, /entry\.restored = false;[\s\S]{0,80}delete entry\.restoredAt;/);
  } finally {
    harness.cleanup();
  }
});

test("H2: an ack.ok cannot promote without a port while connecting", async () => {
  assert.equal(
    worker.applyAckResult({ bridgeState: "connecting", lastError: null }, { ok: true }, false).bridgeState,
    "connecting",
    "no promotion without a live port and a connecting handshake"
  );
  assert.equal(
    worker.applyAckResult({ bridgeState: "connecting", lastError: null }, { ok: true }, true).bridgeState,
    "connected"
  );
  assert.match(bgSource, /canPromote = Boolean\(port && bridgeState === "connecting"\)/);

  const harness = bootWorker();
  globalThis.chrome = harness.chrome;
  try {
    await harness.load();
    await tick();
    harness.port.messageListener({ t: "status", state: "waiting", reason: "discord-closed", detail: "no discord ipc pipe found" });
    assert.equal(harness.query().bridgeState, "waiting");
    harness.port.messageListener({ t: "ack", ok: true });
    assert.equal(harness.query().bridgeState, "waiting", "a late ack does not promote a waiting bridge");
  } finally {
    harness.cleanup();
  }
});

test("H3: a failed post marks the bridge non-connected before reconnecting", async () => {
  assert.match(bgSource, /catch \(error\) \{[\s\S]{0,160}applyFailure\(detail\);[\s\S]{0,120}scheduleReconnect\(\);/);
  const harness = bootWorker({
    onPost(message) {
      if (message.t === "activity") throw new Error("native post failed");
    },
  });
  globalThis.chrome = harness.chrome;
  try {
    await harness.load();
    await tick();
    harness.port.messageListener({ t: "status", state: "connected", appName: "Discord" });
    assert.equal(harness.query().bridgeState, "connected");
    let response = null;
    harness.listeners.message({ kind: "crp-test-presence" }, {}, (value) => { response = value; });
    assert.notEqual(response.bridgeState, "connected", "the failed send invalidates the connected state");
    assert.equal(harness.query().lastError, "native post failed");
  } finally {
    harness.cleanup();
  }
});

test("H4: six consecutive reconnects end in a terminal state cleared by startup or user action", async () => {
  assert.equal(worker.MAX_RECONNECT_ATTEMPTS, 6);
  assert.match(bgSource, /reconnectAttempts >= MAX_RECONNECT_ATTEMPTS[\s\S]{0,80}setHostUnavailable\(\)/);
  assert.match(bgSource, /Host unavailable — restart Chrome or retry from Settings/);

  const captured = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (typeof ms === "number" && ms >= 500) {
      const timer = { fn, ms };
      captured.push(timer);
      return timer;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  globalThis.clearTimeout = (id) => {
    if (id && typeof id === "object" && typeof id.fn === "function") {
      const at = captured.indexOf(id);
      if (at >= 0) captured.splice(at, 1);
      return;
    }
    return realClearTimeout(id);
  };

  const exhaust = (harness) => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      harness.port.disconnectListener();
      const timer = captured.pop();
      assert.ok(timer, "each of the first six failures schedules a reconnect");
      timer.fn();
    }
    harness.port.disconnectListener();
  };

  const harness = bootWorker();
  globalThis.chrome = harness.chrome;
  try {
    await harness.load();
    await tick();
    exhaust(harness);
    let status = harness.query();
    assert.equal(status.bridgeState, "error");
    assert.equal(status.lastError, "host unavailable");
    assert.match(status.reason, /host unavailable/i);
    assert.equal(captured.length, 0, "no seventh reconnect is scheduled");

    assert.ok(harness.listeners.startup, "worker subscribes to runtime.onStartup");
    harness.listeners.startup();
    assert.notEqual(harness.query().bridgeState, "error", "startup clears the terminal state");

    exhaust(harness);
    assert.equal(harness.query().bridgeState, "error");
    harness.listeners.message({ kind: "crp-refresh" }, {}, () => {});
    await tick(30);
    assert.notEqual(harness.query().bridgeState, "error", "a user refresh clears the terminal state");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    harness.cleanup();
  }
});

function bootContent({ hidden = false } = {}) {
  const messages = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const timeouts = [];
  const rafs = [];
  const queries = [];
  let mutation = null;
  let href = TAB_URL;
  const video = { tagName: "VIDEO", paused: false, playbackRate: 1 };
  const add = (bag) => (type, fn) => {
    if (!bag.has(type)) bag.set(type, []);
    bag.get(type).push(fn);
  };
  const document = {
    hidden,
    get visibilityState() { return hidden ? "hidden" : "visible"; },
    readyState: "complete",
    documentElement: {},
    addEventListener: add(docListeners),
    querySelector(selector) {
      if (selector === "video") {
        queries.push(video);
        return video;
      }
      return null;
    },
  };
  const win = { addEventListener: add(winListeners) };
  win.top = win;
  const sandbox = {
    document,
    window: win,
    location: { get href() { return href; }, set href(value) { href = value; } },
    navigator: {},
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(message, cb) { messages.push(message); if (cb) cb(); },
      },
      storage: {
        local: { get(_keys, cb) { cb({ enabled: true }); } },
        onChanged: { addListener() {} },
      },
    },
    CrunchyrollExtract: {
      extract: () => ({
        hasVideo: true, series: "Hidden Series", episodeTitle: "Episode",
        seasonNumber: 1, episodeNumber: 2,
      }),
    },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout(fn, ms) { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout(id) { const timer = timeouts[id - 1]; if (timer) timer.cancelled = true; },
    MutationObserver: class {
      constructor(fn) { mutation = fn; }
      observe() {}
    },
    requestAnimationFrame(fn) { rafs.push(fn); return rafs.length; },
  };
  runInContext(contentSource, createContext(sandbox), { filename: "content.js" });
  return {
    messages,
    timeouts,
    rafs,
    queries,
    mutate() { mutation(); },
    fireDoc(type) { for (const fn of docListeners.get(type) || []) fn({ target: video }); },
    fireWin(type) { for (const fn of winListeners.get(type) || []) fn({}); },
    setUrl(value) { href = value; },
    setHidden(value) { hidden = value; },
    flushTimeouts() {
      const pending = timeouts.splice(0).filter((timer) => !timer.cancelled);
      for (const timer of pending) timer.fn();
    },
  };
}

test("H5: hidden-tab observer flushes synchronously and visibility survives SPA settle", async () => {
  assert.match(contentSource, /!document\.hidden && typeof requestAnimationFrame === "function"[\s\S]{0,120}else if \(document\.hidden\) flush\(\);[\s\S]{0,80}setTimeout\(flush, 0\)/);
  assert.match(contentSource, /report\(false, \{ ignoreSettle: true \}\)/);
  assert.match(contentSource, /settleTimer !== null && !options\.ignoreSettle/);

  const hidden = bootContent({ hidden: true });
  const beforeQueries = hidden.queries.length;
  hidden.mutate();
  assert.equal(hidden.rafs.length, 0, "a hidden tab never schedules an animation frame");
  assert.equal(hidden.timeouts.some((timer) => timer.ms === 0), false, "a hidden tab flushes without a throttled timer");
  assert.ok(hidden.queries.length > beforeQueries, "the hidden observer flushes in the same tick");

  const visible = bootContent();
  visible.setUrl(TAB_URL + "?ep=2");
  visible.fireWin("popstate");
  assert.equal(visible.messages.at(-1).kind, "crp-gone");
  visible.setHidden(true);
  const before = visible.messages.length;
  visible.fireDoc("visibilitychange");
  const sent = visible.messages.slice(before);
  assert.ok(sent.some((message) => message.kind === "crp-state" && message.visible === false),
    "visibility change is reported even inside the SPA settle window");
});
