import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

import { ENABLED_KEY, STATUS_KEY, SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC } from "../config.js";
import { createChrome, createDocument, fireEvent, mountSurface, readSurface, settle } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));

/** Count storage reads on the real fake-chrome API without changing the harness. */
function spyReads(chrome) {
  const reads = [];
  const local = chrome.api.storage.local;
  const realGet = local.get.bind(local);
  local.get = async (keys) => {
    reads.push(keys);
    return realGet(keys);
  };
  return reads;
}

let traceMounts = 0;

async function mountWithPaintTrace(chrome) {
  const doc = createDocument(readSurface(dir, "popup", "html"));
  const bridge = doc.getElementById("bridge");
  const paints = [];
  bridge.attrs = new Proxy(bridge.attrs, {
    set(target, key, value) {
      if (key === "data-state") paints.push(String(value));
      return Reflect.set(target, key, value);
    },
  });
  const previousDocument = globalThis.document;
  const previousChrome = globalThis.chrome;
  globalThis.document = doc;
  globalThis.chrome = chrome.api;
  try {
    const url = new URL(pathToFileURL(join(dir, "popup.js")).href);
    url.searchParams.set("trace", String((traceMounts += 1)));
    await import(url.href);
    await settle();
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
  }
  return { doc, paints };
}

function fixture() {
  const status = {
    bridgeState: "connected",
    updatedAt: Date.now(),
    availability: "available",
    activities: {
      [SOURCE_CRUNCHY]: { details: "Series", state: "S1 E2" },
      [SOURCE_YOUTUBE_MUSIC]: { details: "Track", state: "Artist" },
    },
    hostSources: { [SOURCE_CRUNCHY]: "connected", [SOURCE_YOUTUBE_MUSIC]: "connected" },
    enabled: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true },
  };
  const chrome = createChrome({
    local: { enabled: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true }, [STATUS_KEY]: status },
    status,
  });
  return { chrome, status };
}

test("popup shows both sources and both switches default on", async () => {
  const { chrome } = fixture();
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const rows = ui.doc.querySelectorAll(".source");
    assert.equal(rows.length, 2);
    const crunchy = ui.doc.getElementById("enabled-" + SOURCE_CRUNCHY);
    const youtube = ui.doc.getElementById("enabled-" + SOURCE_YOUTUBE_MUSIC);
    assert.equal(crunchy.checked, true);
    assert.equal(youtube.checked, true);
    assert.equal(crunchy.getAttribute("switch"), "");
    assert.match(ui.doc.getElementById(SOURCE_CRUNCHY + "-now").textContent, /Series/);
    assert.match(ui.doc.getElementById(SOURCE_YOUTUBE_MUSIC + "-detail").textContent, /Artist/);
    assert.equal(ui.doc.getElementById("bridge").textContent, "Active");
  } finally {
    ui.unmount();
  }
});

test("a per-source switch writes only that source flag, keeping the other on", async () => {
  const { chrome } = fixture();
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const toggle = ui.doc.getElementById("enabled-" + SOURCE_CRUNCHY);
    toggle.checked = false;
    fireEvent(toggle, "change");
    await ui.settle();
    const writes = chrome.writes.filter((write) => write.area === "local" && write.values.enabled);
    assert.ok(writes.length > 0);
    const map = writes.at(-1).values.enabled;
    assert.equal(map[SOURCE_CRUNCHY], false);
    assert.equal(map[SOURCE_YOUTUBE_MUSIC], true);
  } finally {
    ui.unmount();
  }
});

test("popup asks the worker with the new message name", async () => {
  const { chrome } = fixture();
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    assert.ok(chrome.requests.some((message) => message.t === "presence-get-status"));
    assert.ok(!chrome.requests.some((message) => message.t === "ytmp-get-status"));
  } finally {
    ui.unmount();
  }
});

// Mutation: restore readStatus()'s own get([STATUS_KEY]) when the worker is silent
// -> reads.length is 2, and the single-read budget below goes red. Passing only
// [ENABLED_KEY] from render() also fails the stored-fallback assertions.
test("popup paints from one storage read and one message, falling back to stored status", async () => {
  const status = {
    bridgeState: "connected",
    updatedAt: Date.now(),
    activities: { [SOURCE_CRUNCHY]: { details: "Series", state: "S1 E2" } },
  };
  const chrome = createChrome({
    local: {
      [ENABLED_KEY]: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true },
      [STATUS_KEY]: status,
    },
    status: null, // worker is silent: the status read with enabled must carry the paint
  });
  const reads = spyReads(chrome);
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    assert.equal(reads.length, 1, JSON.stringify(reads));
    assert.deepEqual(reads[0], [ENABLED_KEY, STATUS_KEY]);
    assert.equal(chrome.requests.length, 1);
    assert.equal(chrome.requests[0].t, "presence-get-status");
    assert.equal(ui.doc.getElementById("bridge").textContent, "Active");
    assert.match(ui.doc.getElementById(SOURCE_CRUNCHY + "-now").textContent, /Series/);
  } finally {
    ui.unmount();
  }
});

// Mutation: let the stored status win over the worker answer -> bridge shows
// "Connected" instead of "Error" and this test goes red.
test("popup keeps the worker answer authoritative over the stored fallback", async () => {
  const chrome = createChrome({
    local: { [STATUS_KEY]: { bridgeState: "connected" } },
    status: { bridgeState: "error", reason: "Live failure" },
  });
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    assert.equal(ui.doc.getElementById("bridge").textContent, "Error");
    assert.match(ui.doc.getElementById("reason").textContent, /Live failure/);
  } finally {
    ui.unmount();
  }
});


test("popup status surface exposes one accessible status contract", async () => {
  const { chrome } = fixture();
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const bridge = ui.doc.getElementById("bridge");
    assert.equal(bridge.getAttribute("role"), "status");
    assert.equal(bridge.getAttribute("aria-live"), "polite");
    assert.equal(bridge.getAttribute("aria-atomic"), "true");
    assert.equal(bridge.textContent, "Active");
    assert.equal(bridge.dataset.state, "active");
    assert.equal(bridge.dataset.tone, "connected");
  } finally {
    ui.unmount();
  }
});

test("waiting status label carries a reason, never bare Waiting", async () => {
  const status = { bridgeState: "waiting", reason: "Discord is not running" };
  const chrome = createChrome({
    local: { [STATUS_KEY]: status },
    status,
  });
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const bridge = ui.doc.getElementById("bridge");
    assert.match(bridge.textContent, /waiting for/i);
    assert.notEqual(bridge.textContent, "Waiting");
    assert.equal(bridge.dataset.tone, "waiting");
  } finally {
    ui.unmount();
  }
});

test("first status paint uses cached active state, never Starting", async () => {
  const { chrome } = fixture();
  chrome.setStatus(null);
  const { doc, paints } = await mountWithPaintTrace(chrome);
  assert.equal(paints[0], "active", JSON.stringify(paints));
  assert.equal(doc.getElementById("bridge").dataset.state, "active");
  assert.equal(doc.getElementById("bridge").hidden, false);
  assert.doesNotMatch(readSurface(dir, "popup", "html"), /data-state="starting"|>\s*Starting\s*</);
});

test("no cached status still allows a Starting paint", async () => {
  const chrome = createChrome({
    local: { [ENABLED_KEY]: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true } },
    status: { bridgeState: "connecting" },
  });
  const { doc, paints } = await mountWithPaintTrace(chrome);
  assert.ok(paints.includes("starting"), JSON.stringify(paints));
  assert.equal(doc.getElementById("bridge").dataset.state, "starting");
});

test("settings is a cogwheel button, first in the header, named Settings", async () => {
  const { chrome } = fixture();
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const header = ui.doc.querySelector("header");
    const firstElement = header.children.filter((node) => node.nodeType === 1)[0];
    const button = ui.doc.getElementById("open-options");
    assert.equal(firstElement, button);
    assert.equal(button.tagName, "BUTTON");
    assert.ok(button.getAttribute("class").split(/\s+/).includes("settings-cog"));
    const classes = header.children
      .filter((node) => node.nodeType === 1)
      .map((node) => node.getAttribute("class") || "");
    assert.deepEqual(classes, ["settings-cog", "mark", "name", "pill"]);
    assert.notEqual(ui.doc.querySelector(".mark svg"), null);
    assert.equal(ui.doc.querySelector(".name").textContent, "Presence Suite");
    assert.equal(button.getAttribute("aria-label"), "Settings");
    assert.equal(button.getAttribute("title"), "Settings");
    assert.equal(button.textContent.trim(), "");
    assert.notEqual(button.querySelector("svg"), null);
    fireEvent(button, "click");
    assert.equal(chrome.optionsOpened, 1);
    assert.ok(!readSurface(dir, "popup", "html").includes(">Settings<"));
  } finally {
    ui.unmount();
  }
});

test("popup shell uses one blurple accent and the kit geometry", () => {
  const html = readSurface(dir, "popup", "html");
  const css = readSurface(dir, "popup", "css");
  const kit = readSurface(dir, join("ui-kit", "components"), "css");
  assert.equal((css.match(/--accent\s*:/g) || []).length, 1);
  assert.match(css, /--accent:\s*#5B6CFF/);
  assert.doesNotMatch(css, /--accent-2|--ok\s*:|--warn\s*:/);
  assert.doesNotMatch(html, /<style\b/i);
  const links = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(links, ["ui-kit/tokens.css", "ui-kit/components.css", "popup.css"]);
  assert.match(css, /--accent:\s*#5B6CFF\s*;/, 'the dark accent is blurple');
  assert.match(readFileSync(join(dir, 'assets', 'icon.svg'), 'utf8'), /stroke="#5B6CFF"/, 'the icon uses the product accent');
  assert.match(kit, /header,\s*\.settings-header\s*\{[^}]*min-height:\s*44px/);
  assert.match(kit, /\.mark\s*\{[^}]*width:\s*20px/);
  const active = kit.match(/\.pill\[data-state="active"\][\s\S]*?\}/)?.[0];
  assert.ok(active);
  assert.match(active, /color:\s*var\(--accent\)/);
  assert.match(css, /\.toggle input:checked\s*\{[^}]*background:\s*var\(--accent\)/);
  assert.match(kit, /\.toggle input\s*\{[^}]*width:\s*36px;[^}]*height:\s*20px/);
  assert.match(kit, /\.card\s*\{[^}]*border-radius:\s*var\(--radius-md\)/);
});

test("popup mark carries the broadcast glyph and icons exist at every size", () => {
  const html = readSurface(dir, "popup", "html");
  const mark = (html.match(/<span class="mark"[\s\S]*?<\/span>/) || [])[0];
  assert.ok(mark, "the header has a mark tile");
  assert.match(mark, /viewBox="0 0 20 20"/);
  assert.match(mark, /M8\.25 6\.103 A4\.5 4\.5 0 0 1 8\.25 13\.897/);
  assert.match(mark, /<circle cx="6" cy="10" r="1\.5"/);
  assert.doesNotMatch(mark, /M4 17v3/, "the old ascending bars are gone");
  for (const size of [16, 24, 32, 48, 128]) {
    const png = readFileSync(join(dir, "icons", "icon" + size + ".png"));
    assert.equal(png.readUInt32BE(16), size, "icon" + size + " width");
    assert.equal(png.readUInt32BE(20), size, "icon" + size + " height");
  }
});

test("connection reason is a footer caption, not a page title", async () => {
  const { chrome } = fixture();
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const reason = ui.doc.getElementById("reason");
    assert.equal(reason.textContent, "Connected to Discord.");
    assert.equal(reason.getAttribute("class"), "reason");
    assert.equal(reason.parentElement.tagName, "FOOTER");
    assert.notEqual(ui.doc.querySelector("h1").textContent, "Connected to Discord.");
  } finally {
    ui.unmount();
  }
});

test("P1-4 a stale persisted status never paints Connected when the worker is silent", async () => {
  const status = {
    bridgeState: "connected",
    updatedAt: Date.now() - 10 * 60 * 1000,
    activities: { [SOURCE_CRUNCHY]: { details: "Series", state: "S1 E2" } },
  };
  const chrome = createChrome({
    local: { [ENABLED_KEY]: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true }, [STATUS_KEY]: status },
    status: null,
  });
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    const bridge = ui.doc.getElementById("bridge");
    assert.notEqual(bridge.textContent, "Active");
    assert.match(bridge.textContent, /waiting/i);
    assert.match(ui.doc.getElementById("reason").textContent, /out of date/i);
  } finally {
    ui.unmount();
  }
});

test("P2-2 popup splits the bridge pill per source", async () => {
  const status = {
    bridgeState: "connected",
    updatedAt: Date.now(),
    activities: {
      [SOURCE_CRUNCHY]: { details: "Series", state: "S1 E2" },
      [SOURCE_YOUTUBE_MUSIC]: { details: "Track", state: "Artist" },
    },
    hostSources: { [SOURCE_CRUNCHY]: "waiting", [SOURCE_YOUTUBE_MUSIC]: "connected" },
    enabled: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true },
  };
  const chrome = createChrome({
    local: { enabled: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true }, [STATUS_KEY]: status },
    status,
  });
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    assert.equal(ui.doc.getElementById(SOURCE_CRUNCHY + "-status").textContent, "Watching \u00b7 Waiting");
    assert.equal(ui.doc.getElementById(SOURCE_YOUTUBE_MUSIC + "-status").textContent, "Listening \u00b7 Connected");
  } finally {
    ui.unmount();
  }
});

test("minor1 bridge waiting wins over hostSources in the per-source line", async () => {
  const status = {
    bridgeState: "waiting",
    reason: "Discord is not running",
    updatedAt: Date.now(),
    activities: {
      [SOURCE_CRUNCHY]: { details: "Series" },
      [SOURCE_YOUTUBE_MUSIC]: { details: "Track" },
    },
    hostSources: { [SOURCE_CRUNCHY]: "connected", [SOURCE_YOUTUBE_MUSIC]: "connected" },
    enabled: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true },
  };
  const chrome = createChrome({
    local: { enabled: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true }, [STATUS_KEY]: status },
    status,
  });
  const ui = await mountSurface({ surface: "popup", extensionDir: dir, chrome });
  try {
    assert.equal(ui.doc.getElementById(SOURCE_YOUTUBE_MUSIC + "-status").textContent, "Listening \u00b7 Waiting");
    assert.equal(ui.doc.getElementById(SOURCE_CRUNCHY + "-status").textContent, "Watching \u00b7 Waiting");
  } finally {
    ui.unmount();
  }
});
