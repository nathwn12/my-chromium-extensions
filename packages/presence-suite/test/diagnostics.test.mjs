import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEBUG_KEY, DEBUG_LOG_KEY, DEBUG_LOG_MAX, DEFAULT_CLIENT_ID, mergeDebugLines } from "../config.js";
import { createWorker } from "../background.js";
import { createHost } from "../native/host.mjs";
import { createTimingLog } from "../native/ipc.mjs";
import { createChrome, fireEvent, mountSurface } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const LOG_PATH = "/debug/timing.jsonl";

function fakeFs() {
  const files = new Map();
  return {
    files,
    existsSync: (at) => files.has(at),
    mkdirSync: () => {},
    statSync: (at) => ({ size: Buffer.byteLength(files.get(at) || "", "utf8") }),
    appendFileSync: (at, text) => files.set(at, (files.get(at) || "") + text),
    readFileSync: (at) => files.get(at) || "",
  };
}

function linesOf(fs) {
  return (fs.files.get(LOG_PATH) || "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function fakeChrome(local = {}) {
  const writes = [];
  const state = { local: { ...local }, session: {} };
  const port = {
    posts: [],
    onMessage: { addListener() {}, removeListener() {} },
    onDisconnect: { addListener() {}, removeListener() {} },
    postMessage(message) { this.posts.push(message); },
    disconnect() {},
  };
  const area = (name) => ({
    async get(keys) {
      if (keys == null) return { ...state[name] };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (key in state[name]) out[key] = state[name][key];
      return out;
    },
    async set(values) {
      writes.push({ area: name, values: { ...values } });
      Object.assign(state[name], values);
    },
  });
  const api = {
    runtime: {
      lastError: undefined,
      connectNative() { return port; },
      onMessage: { addListener() {} },
    },
    storage: {
      local: area("local"),
      session: area("session"),
      onChanged: { addListener() {} },
    },
    alarms: { create() {}, get() {} },
  };
  return { api, writes, state, port };
}

async function settle(turns = 12) {
  for (let index = 0; index < turns; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("timing log is off by default, logs every hop, and caps appended bytes", () => {
  const fs = fakeFs();
  let clock = 1000;
  const timing = createTimingLog({ logPath: LOG_PATH, fs, now: () => clock });
  timing.receive(900, "a1");
  timing.send("n1");
  timing.ack("n1");
  assert.equal(fs.files.has(LOG_PATH), false, "no write before the flag is on");

  timing.setEnabled(true);
  clock = 1100;
  timing.receive(1050, "a1");
  clock = 1110;
  timing.send("n1");
  clock = 1130;
  timing.ack("n1");
  clock = 1140;
  timing.timeout("n2");
  clock = 1150;
  timing.error("n3");
  const written = linesOf(fs);
  assert.deepEqual(written.map((line) => line.hop), [
    "host.receive", "ipc.send", "ipc.ack", "ipc.timeout", "ipc.error",
  ]);
  assert.equal(written[0].transportMs, 50);
  assert.equal(written[2].ackMs, 20);

  const cappedFs = fakeFs();
  const capped = createTimingLog({ logPath: LOG_PATH, fs: cappedFs, now: () => clock, limitBytes: 200 });
  capped.setEnabled(true);
  for (let index = 0; index < 20; index += 1) capped.send("n" + index);
  assert.ok(Buffer.byteLength(cappedFs.files.get(LOG_PATH) || "", "utf8") <= 200, "cap holds");

  const before = fs.files.get(LOG_PATH);
  timing.setEnabled(false);
  timing.send("n4");
  assert.equal(fs.files.get(LOG_PATH), before, "off means no further writes");
});

test("host logs timing hops without any activity text", async () => {
  const fs = fakeFs();
  let clock = 2000;
  const timing = createTimingLog({ logPath: LOG_PATH, fs, now: () => clock });
  const sent = [];
  const client = {
    ready: false,
    async connect() { this.ready = true; return { ok: true }; },
    async setActivity() { return { ok: true }; },
    close() { this.ready = false; },
  };
  const host = createHost({
    send: (message) => sent.push(message),
    createClient: () => client,
    createIpcClient: () => client,
    timing,
    clientId: DEFAULT_CLIENT_ID,
  });
  await host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "ipc" });
  await host.handle({
    t: "activity",
    source: "youtube-music",
    id: "a1",
    debug: true,
    sentAt: 1960,
    activity: { details: "Secret Title", state: "Secret Artist", pageUrl: "https://secret.example/song" },
  });
  clock = 2010;
  timing.send("n1");
  clock = 2040;
  timing.ack("n1");
  clock = 2050;
  timing.timeout("n2");
  clock = 2060;
  timing.error("n3");

  const text = fs.files.get(LOG_PATH) || "";
  const written = linesOf(fs);
  assert.deepEqual(written.map((line) => line.hop), [
    "host.receive", "ipc.send", "ipc.ack", "ipc.timeout", "ipc.error",
  ]);
  assert.equal(written[0].transportMs, 40);
  assert.equal(written[2].ackMs, 30);
  assert.equal(text.includes("Secret"), false, "no track text");
  assert.equal(text.includes("https://"), false, "no URLs");
  host.close();
});

test("host answers a debug-log request with the last N lines", async () => {
  const fs = fakeFs();
  let clock = 3000;
  const timing = createTimingLog({ logPath: LOG_PATH, fs, now: () => clock });
  timing.setEnabled(true);
  for (let index = 0; index < 5; index += 1) {
    clock += 10;
    timing.send("n" + index);
  }
  const sent = [];
  const host = createHost({ send: (message) => sent.push(message), timing });
  await host.handle({ t: "debug-log", id: "d1", limit: 2 });
  const reply = sent.find((message) => message.t === "debug-log");
  assert.equal(reply.ok, true);
  assert.equal(reply.id, "d1");
  assert.equal(reply.lines.length, 2);
  assert.deepEqual(reply.lines.map((line) => line.nonce), ["n3", "n4"]);
});

test("flag off writes no browser ring entries; on records content.report and background.receive", async () => {
  const off = fakeChrome();
  const offWorker = createWorker({ chrome: off.api, now: () => 4000 });
  await offWorker.start();
  offWorker.handleMessage({ t: "presence-debug-report", entry: { ts: 4001, hop: "content.report" } }, {});
  offWorker.handleMessage({ t: "presence-state", source: "unknown", state: { at: 4002 } }, {});
  await settle();
  assert.equal(off.writes.some((write) => write.values[DEBUG_LOG_KEY]), false, "no ring write when off");

  const on = fakeChrome({ [DEBUG_KEY]: true });
  const onWorker = createWorker({ chrome: on.api, now: () => 5000 });
  await onWorker.start();
  onWorker.handleMessage({
    t: "presence-debug-report",
    entry: { ts: 5001, hop: "content.report", cmd: "presence-state", ok: true, result: "sent" },
  }, {});
  onWorker.handleMessage({ t: "presence-state", source: "unknown", state: { at: 5002 } }, {});
  await settle();
  const entries = on.state.local[DEBUG_LOG_KEY];
  assert.deepEqual(entries.map((entry) => entry.hop), ["content.report", "background.receive"]);
  assert.equal(entries[1].sentAt, 5002);
});

test("browser timing ring caps at 500 entries", async () => {
  const fx = fakeChrome({ [DEBUG_KEY]: true });
  const worker = createWorker({ chrome: fx.api, now: () => 6000 });
  await worker.start();
  for (let index = 0; index < DEBUG_LOG_MAX + 20; index += 1) {
    worker.handleMessage({
      t: "presence-debug-report",
      entry: { ts: 6000 + index, hop: "content.report", cmd: "presence-state", ok: true, result: "sent" },
    }, {});
  }
  await settle(30);
  const entries = fx.state.local[DEBUG_LOG_KEY];
  assert.equal(entries.length, DEBUG_LOG_MAX);
  assert.equal(entries[0].ts, 6020);
  assert.equal(entries.at(-1).ts, 6000 + DEBUG_LOG_MAX + 19);
});

test("merged timing view orders browser and host lines by timestamp", () => {
  const merged = mergeDebugLines(
    [{ ts: 2, hop: "background.receive" }, { ts: 4, hop: "background.hostSend" }],
    [{ ts: 1, hop: "host.receive" }, { ts: 3, hop: "ipc.ack" }]
  );
  assert.deepEqual(merged.map((line) => line.ts), [1, 2, 3, 4]);
  assert.deepEqual(mergeDebugLines([{ ts: 1 }, { ts: 2 }], [{ ts: 3 }], 2).map((line) => line.ts), [2, 3]);
});

test("content script emits a data-free content.report when debug is on", () => {
  const sent = [];
  const listeners = Object.create(null);
  const chrome = {
    runtime: {
      lastError: null,
      sendMessage(message, cb) { sent.push(message); if (cb) cb(); },
    },
    storage: {
      local: {
        get(keys, cb) {
          cb(keys.includes(DEBUG_KEY) ? { [DEBUG_KEY]: true } : { enabled: { "youtube-music": true } });
        },
      },
      onChanged: { addListener() {} },
    },
  };
  const ctx = createContext({
    document: {
      readyState: "complete",
      visibilityState: "visible",
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    },
    window: { addEventListener() {} },
    chrome,
    navigator: {},
    location: { href: "https://music.youtube.com/watch?v=abcdefghijk" },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
    Date,
    JSON,
    Math,
    String,
    Number,
    Boolean,
    Object,
    Array,
    isFinite,
    YoutubeExtract: {
      read: () => ({ title: "Secret Title", paused: false, position: 10, duration: 200, playbackRate: 1 }),
      sourceForLocation: () => "youtube-music",
      mediaSourceOf: () => null,
      clockAgreesOf: () => false,
    },
  });
  runInContext("globalThis.top = globalThis", ctx);
  runInContext(readFileSync(join(dir, "content.js"), "utf8"), ctx);
  const reports = sent.filter((message) => message.t === "presence-debug-report");
  assert.ok(reports.length > 0, "a debug report was sent");
  assert.equal(reports[0].entry.hop, "content.report");
  assert.equal(typeof reports[0].entry.ok, "boolean");
  assert.equal(JSON.stringify(reports).includes("Secret"), false, "no track text in debug messages");
});

test("options toggle writes debugTiming and the log view merges host lines", async () => {
  const chrome = createChrome({
    local: {
      [DEBUG_KEY]: true,
      [DEBUG_LOG_KEY]: [{ ts: 2, hop: "background.receive", cmd: "presence-state" }],
    },
    status: { bridgeState: "connected" },
  });
  const realSend = chrome.api.runtime.sendMessage.bind(chrome.api.runtime);
  chrome.api.runtime.sendMessage = (message, callback) => {
    if (message.t === "presence-debug-log") {
      Promise.resolve().then(() => callback({
        ok: true,
        lines: [{ ts: 1, hop: "host.receive", cmd: "SET_ACTIVITY" }, { ts: 3, hop: "ipc.ack" }],
      }));
      return undefined;
    }
    return realSend(message, callback);
  };
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const toggle = ui.doc.getElementById("debug-timing");
    assert.equal(toggle.checked, true);
    assert.match(ui.doc.getElementById("debug-status").textContent, /^Host connected/);
    const log = ui.doc.getElementById("debug-log").value;
    const hops = log.split("\n").map((line) => JSON.parse(line).hop);
    assert.deepEqual(hops, ["host.receive", "background.receive", "ipc.ack"]);

    toggle.checked = false;
    fireEvent(toggle, "change");
    await ui.settle();
    assert.equal(chrome.writes.at(-1).values[DEBUG_KEY], false);
  } finally {
    ui.unmount();
  }
});