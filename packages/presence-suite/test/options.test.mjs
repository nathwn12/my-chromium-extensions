import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLOCK_DETAILED,
  CLOCK_MINIMAL,
  DEFAULT_CLIENT_IDS,
  DEBUG_KEY,
  DEBUG_LOG_KEY,
  ENABLED_KEY,
  SETTINGS_KEY,
  SOURCE_CRUNCHY,
  SOURCE_YOUTUBE_MUSIC,
  STATUS_KEY,
  clientIdKey,
} from "../config.js";
import { createChrome, createDocument, fireEvent, mountSurface, readSurface } from "./helpers/fake-ui.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const OVERRIDE = "123456789012345678";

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

// Mutation: restore options.js load() to get([ENABLED_KEY, STATUS_KEY]) followed by
// one get([clientIdKey(source)]) per source in the loop -> 3 reads instead of 1.
test("options load fetches enabled, display settings, status and every client ID in a single storage read", async () => {
  const chrome = createChrome({
    local: {
      [ENABLED_KEY]: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true },
      [STATUS_KEY]: { bridgeState: "connected" },
      [clientIdKey(SOURCE_CRUNCHY)]: OVERRIDE,
    },
  });
  const reads = spyReads(chrome);
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    assert.equal(reads.length, 1, JSON.stringify(reads));
    assert.deepEqual(reads[0], [
      ENABLED_KEY,
      SETTINGS_KEY,
      STATUS_KEY,
      DEBUG_KEY,
      DEBUG_LOG_KEY,
      clientIdKey(SOURCE_CRUNCHY),
      clientIdKey(SOURCE_YOUTUBE_MUSIC),
    ]);
    // Both values are resolved from that one result, not from later reads.
    assert.equal(ui.doc.getElementById("enabled-" + SOURCE_CRUNCHY).checked, true);
    assert.equal(ui.doc.getElementById("clientId-" + SOURCE_CRUNCHY).value, OVERRIDE);
    assert.equal(
      ui.doc.getElementById("clientId-" + SOURCE_YOUTUBE_MUSIC).value,
      DEFAULT_CLIENT_IDS[SOURCE_YOUTUBE_MUSIC]
    );
  } finally {
    ui.unmount();
  }
});

// Mutation: restore the unconditional host line (labels[source] from status.hostSources)
// -> the switched-off source shows "Connected" with data-state="connected", not "Off".
test("options shows Off and clears the host state for a switched-off source", async () => {
  const status = {
    bridgeState: "connected",
    hostSources: { [SOURCE_CRUNCHY]: "connected", [SOURCE_YOUTUBE_MUSIC]: "connected" },
  };
  const chrome = createChrome({
    local: {
      [ENABLED_KEY]: { [SOURCE_CRUNCHY]: false, [SOURCE_YOUTUBE_MUSIC]: true },
      [STATUS_KEY]: status,
    },
    status,
  });
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const offHost = ui.doc.getElementById(SOURCE_CRUNCHY + "-host");
    assert.equal(offHost.textContent, "Off");
    assert.equal(offHost.getAttribute("data-state"), null);

    // Enabled sources keep the existing host copy and state.
    const onHost = ui.doc.getElementById(SOURCE_YOUTUBE_MUSIC + "-host");
    assert.equal(onHost.textContent, "Connected");
    assert.equal(onHost.dataset.state, "connected");
  } finally {
    ui.unmount();
  }
});

test("options paints detailed clock and both buttons off when settings are missing or corrupt", async () => {
  for (const stored of [undefined, "junk"]) {
    const chrome = createChrome(stored === undefined ? {} : { local: { [SETTINGS_KEY]: stored } });
    const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
    try {
      assert.equal(ui.doc.getElementById("clock-detailed").checked, true, String(stored));
      assert.equal(ui.doc.getElementById("button-listen").checked, false, String(stored));
      assert.equal(ui.doc.getElementById("button-album").checked, false, String(stored));
    } finally {
      ui.unmount();
    }
  }
});

test("options display switches write one settings record and re-read it", async () => {
  const chrome = createChrome({
    local: { [SETTINGS_KEY]: { clock: CLOCK_DETAILED, listenButton: false, albumButton: true } },
  });
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const clock = ui.doc.getElementById("clock-detailed");
    const listen = ui.doc.getElementById("button-listen");
    const album = ui.doc.getElementById("button-album");
    assert.equal(clock.checked, true);
    assert.equal(listen.checked, false);
    assert.equal(album.checked, true);

    clock.checked = false;
    fireEvent(clock, "change");
    await ui.settle();
    const writes = () => chrome.writes.filter((write) => write.area === "local" && write.values[SETTINGS_KEY]);
    assert.deepEqual(writes().at(-1).values[SETTINGS_KEY], {
      clock: CLOCK_MINIMAL, listenButton: false, albumButton: true,
      crunchyWatchButton: true, crunchySeriesButton: true, crunchyTimestamps: true,
    });
    assert.equal(clock.checked, false, "the saved value is re-read, not a stale local state");

    listen.checked = true;
    fireEvent(listen, "change");
    await ui.settle();
    assert.deepEqual(writes().at(-1).values[SETTINGS_KEY], {
      clock: CLOCK_MINIMAL, listenButton: true, albumButton: true,
      crunchyWatchButton: true, crunchySeriesButton: true, crunchyTimestamps: true,
    });

    album.checked = false;
    fireEvent(album, "change");
    await ui.settle();
    assert.deepEqual(writes().at(-1).values[SETTINGS_KEY], {
      clock: CLOCK_MINIMAL, listenButton: true, albumButton: false,
      crunchyWatchButton: true, crunchySeriesButton: true, crunchyTimestamps: true,
    });

    await chrome.api.storage.local.set({
      [SETTINGS_KEY]: { clock: CLOCK_DETAILED, listenButton: true, albumButton: true },
    });
    await ui.settle();
    assert.equal(clock.checked, true, "an external write is re-read by the options page");
    assert.equal(listen.checked, true);
    assert.equal(album.checked, true);
  } finally {
    ui.unmount();
  }
});

test("a saved toggle renders from the storage-change load, not a second explicit load", async () => {
  const chrome = createChrome({
    local: {
      [ENABLED_KEY]: { [SOURCE_CRUNCHY]: true, [SOURCE_YOUTUBE_MUSIC]: true },
      [SETTINGS_KEY]: { clock: CLOCK_MINIMAL, listenButton: true, albumButton: true },
    },
  });
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const statusReads = () => chrome.requests.filter((request) => request.t === "presence-get-status").length;
    const toggle = ui.doc.getElementById("enabled-" + SOURCE_CRUNCHY);
    toggle.checked = false;
    fireEvent(toggle, "change");
    await ui.settle();
    assert.equal(statusReads(), 2, "one boot read and one read for the toggle");
    assert.equal(ui.doc.getElementById(SOURCE_CRUNCHY + "-activity").textContent, "Crunchyroll off");

    const clock = ui.doc.getElementById("clock-detailed");
    clock.checked = true;
    fireEvent(clock, "change");
    await ui.settle();
    assert.equal(statusReads(), 3, "a display switch also renders once");

    const field = ui.doc.getElementById("clientId-" + SOURCE_CRUNCHY);
    field.value = OVERRIDE;
    fireEvent(field, "change");
    await ui.settle();
    assert.equal(statusReads(), 4, "a client id save also renders once");
    assert.equal(field.value, OVERRIDE);
  } finally {
    ui.unmount();
  }
});

test("options shell has a back arrow, Settings title and Connected pill", () => {
  const html = readSurface(dir, "options", "html");
  const css = readSurface(dir, "options", "css");
  const kit = readSurface(dir, join("ui-kit", "components"), "css");
  assert.equal((css.match(/--accent\s*:/g) || []).length, 1);
  assert.match(css, /--accent:\s*#5B6CFF/);
  assert.doesNotMatch(html, /<style\b/i);
  const links = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(links, ["ui-kit/tokens.css", "ui-kit/components.css", "options.css"]);
  assert.match(html, /<main class="popup settings">/);
  const header = html.match(/<div class="settings-header">[\s\S]*?<\/div>/)?.[0];
  assert.ok(header);
  assert.match(header, /class="back"[^>]*href="popup.html"/);
  assert.match(header, /<h1 class="settings-title">Settings<\/h1>/);
  assert.match(header, /id="bridgeState" class="pill"[^>]*>Connected</);
  assert.match(kit, /\.settings\s*\{[^}]*max-width:\s*560px/);
  assert.match(kit, /\.settings-title\s*\{[^}]*font-size:\s*15px/);
});

test("options starts with About and ends with the diagnostics card", () => {
  const html = readSurface(dir, "options", "html");
  const cards = [...html.matchAll(/<section class="card[^"]*"[\s\S]*?<\/section>/g)].map((match) => match[0]);
  assert.ok(cards.length >= 4, "every section stays a card");
  assert.match(cards[0], /<h2 class="source-name">About<\/h2>/);
  assert.match(cards[0], /Shows your playback in Discord\. Local only\./);
  const last = cards.at(-1);
  assert.match(last, /class="card diagnostics"/);
  for (const id of ["debug-timing", "debug-copy", "debug-log", "refresh", "diagnostics"])
    assert.ok(last.includes('id="' + id + '"'), id);
  assert.match(last, /200 lines/);
  for (const id of [
    "enabled-crunchy", "clientId-crunchy", "enabled-youtube-music", "clientId-youtube-music",
    "clock-detailed", "button-listen", "button-album",
  ]) assert.ok(html.includes('id="' + id + '"'), id);
});

test("shipped display defaults keep the detailed clock on and both buttons off", () => {
  const doc = createDocument(readSurface(dir, "options", "html"));
  assert.equal(doc.getElementById("clock-detailed").checked, true);
  assert.equal(doc.getElementById("button-listen").checked, false);
  assert.equal(doc.getElementById("button-album").checked, false);
  assert.equal(doc.getElementById("crunchy-timestamps").checked, true);
  assert.equal(doc.getElementById("crunchy-watch-button").checked, true);
  assert.equal(doc.getElementById("crunchy-series-button").checked, true);
});

test("P1-3 a presenceStatus change does not clobber an application ID being typed", async () => {
  const chrome = createChrome({});
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const field = ui.doc.getElementById("clientId-" + SOURCE_CRUNCHY);
    field.focus();
    field.value = "12345";
    fireEvent(field, "input");
    await chrome.api.storage.local.set({
      [STATUS_KEY]: { bridgeState: "connected", updatedAt: Date.now() },
    });
    await ui.settle();
    assert.equal(field.value, "12345", "the in-progress value survives a status re-render");
  } finally {
    ui.unmount();
  }
});

test("P1-4 a stale persisted status never paints Connected in options", async () => {
  const chrome = createChrome({
    local: {
      [STATUS_KEY]: { bridgeState: "connected", updatedAt: Date.now() - 10 * 60 * 1000 },
    },
  });
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const bridge = ui.doc.getElementById("bridgeState");
    assert.notEqual(bridge.textContent, "Connected");
    assert.match(ui.doc.getElementById("reason").textContent, /out of date/i);
  } finally {
    ui.unmount();
  }
});

test("minor5 IME composition guards the application ID field dirty state", async () => {
  const chrome = createChrome({});
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const field = ui.doc.getElementById("clientId-" + SOURCE_CRUNCHY);
    fireEvent(field, "compositionstart");
    field.value = "999";
    fireEvent(field, "input");
    fireEvent(field, "change");
    await ui.settle();
    assert.equal(field.value, "999", "a change during composition does not reset or persist the field");
    assert.equal(chrome.writes.some((w) => w.values[clientIdKey(SOURCE_CRUNCHY)] !== undefined), false, "no persist during composition");
    await chrome.api.storage.local.set({ [clientIdKey(SOURCE_CRUNCHY)]: OVERRIDE });
    await ui.settle();
    assert.equal(field.value, "999", "a re-render during composition does not clobber the field");
    fireEvent(field, "compositionend");
    field.value = OVERRIDE;
    fireEvent(field, "change");
    await ui.settle();
    assert.equal(field.value, OVERRIDE, "a change after compositionend persists normally");
  } finally {
    ui.unmount();
  }
});
test("minor3 blur-mid-composition cancels without persisting and clears composing state", async () => {
  const chrome = createChrome({});
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const field = ui.doc.getElementById("clientId-" + SOURCE_CRUNCHY);
    const stored = field.value;
    fireEvent(field, "compositionstart");
    field.value = OVERRIDE;
    fireEvent(field, "input");
    fireEvent(field, "change");
    await ui.settle();
    assert.equal(chrome.writes.some((w) => w.values[clientIdKey(SOURCE_CRUNCHY)] !== undefined), false, "no persist during composition");
    fireEvent(field, "blur");
    await ui.settle();
    assert.equal(
      chrome.writes.some((w) => w.values[clientIdKey(SOURCE_CRUNCHY)] !== undefined),
      false,
      "blur mid-composition cancels instead of persisting the uncommitted value"
    );
    assert.equal(field.value, stored, "field reverts to the stored value");
    field.value = OVERRIDE;
    fireEvent(field, "change");
    await ui.settle();
    assert.equal(
      chrome.writes.filter((w) => w.values[clientIdKey(SOURCE_CRUNCHY)] !== undefined).at(-1)?.values[clientIdKey(SOURCE_CRUNCHY)],
      OVERRIDE,
      "composing state is cleared, so a later committed change persists"
    );
  } finally {
    ui.unmount();
  }
});

test("minor2 a status stamp more than 5s in the future paints waiting in options", async () => {
  const chrome = createChrome({
    local: {
      [STATUS_KEY]: { bridgeState: "connected", updatedAt: Date.now() + 60_000 },
    },
  });
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const bridge = ui.doc.getElementById("bridgeState");
    assert.notEqual(bridge.textContent, "Connected", "a future-dated status never paints Connected");
    assert.match(ui.doc.getElementById("reason").textContent, /out of date/i);
  } finally {
    ui.unmount();
  }
});

test("minor3 blur-mid-composition empty value leaves stored application ID intact", async () => {
  const chrome = createChrome({
    local: { [clientIdKey(SOURCE_CRUNCHY)]: OVERRIDE },
  });
  const ui = await mountSurface({ surface: "options", extensionDir: dir, chrome });
  try {
    const field = ui.doc.getElementById("clientId-" + SOURCE_CRUNCHY);
    assert.equal(field.value, OVERRIDE, "stored override is shown at load");
    fireEvent(field, "compositionstart");
    field.value = "";
    fireEvent(field, "input");
    fireEvent(field, "blur");
    await ui.settle();
    assert.equal(chrome.state.local[clientIdKey(SOURCE_CRUNCHY)], OVERRIDE, "uncommitted empty value never reaches storage");
    assert.equal(
      chrome.writes.some((w) => w.values[clientIdKey(SOURCE_CRUNCHY)] !== undefined),
      false,
      "blur mid-composition writes nothing"
    );
    assert.equal(field.value, OVERRIDE, "field reverts to the stored value");
  } finally {
    ui.unmount();
  }
});
