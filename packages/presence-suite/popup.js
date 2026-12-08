/**
 * Presence Suite popup controller.
 *
 * Plain ES module, no build. Shares config.js and bridge-status.js with the
 * worker so the vocabulary cannot drift. Each source row has its own switch;
 * status.detail (a raw native diagnostic) is never rendered, only the
 * friendly reason from presentStatus().
 */

import {
  ENABLED_KEY,
  SOURCES,
  SOURCE_META,
  resolveEnabled,
} from "./config.js";
import { CONNECTING_COPY, STATUS_KEY, presentStatus, statusForDisplay } from "./bridge-status.js";

const el = (id) => document.getElementById(id);
const bridgeEl = el("bridge");
const reasonEl = el("reason");
const toggles = new Map(
  SOURCES.map((source) => [source, el("enabled-" + source)])
);

const artEls = new Map();
for (const source of SOURCES) {
  const now = el(source + "-now");
  if (!now || !now.parentElement) continue;
  const art = document.createElement("img");
  art.setAttribute("id", "art-" + source);
  art.setAttribute("class", "source-art");
  art.setAttribute("alt", "");
  art.setAttribute("aria-hidden", "true");
  art.setAttribute("style", "display:block;width:40px;height:40px;border-radius:6px;object-fit:cover;");
  art.hidden = true;
  now.parentElement.appendChild(art);
  artEls.set(source, art);
}

/** One title/detail pair for a source's activity, or the empty state. */
function describeActivity(activity) {
  if (!activity || typeof activity !== "object") return { title: "Nothing playing", detail: "" };
  const title = typeof activity.details === "string" && activity.details ? activity.details : "Playing";
  const rawState = typeof activity.state === "string" ? activity.state : "";
  const detail = rawState && rawState.toLowerCase() !== title.toLowerCase() ? rawState : "";
  return { title, detail };
}

function ask(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        void chrome.runtime.lastError;
        resolve(response || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

/** The worker's live view, or the status already read during this paint. */
async function readStatus(fallback = {}) {
  const live = await ask({ t: "presence-get-status" });
  if (live) return live;
  return fallback || {};
}

/** One status contract: state, tone, label and reason. */
function statusView(status, enabled) {
  const raw = presentStatus(status);
  const anyOn = SOURCES.some((source) => enabled[source] !== false);
  if (!anyOn) {
    return { state: "off", tone: "off", label: "Off", reason: null, isError: false };
  }
  if (raw.isError) {
    return { state: "error", tone: "error", label: "Error", reason: raw.reason, isError: true };
  }
  if (raw.state === "connected") {
    return { state: "active", tone: "connected", label: "Active", reason: "Connected to Discord.", isError: false };
  }
  if (raw.state === "connecting") {
    return { state: "starting", tone: "starting", label: "Starting", reason: raw.reason || CONNECTING_COPY, isError: false };
  }
  if (raw.state === "off") {
    return { state: "off", tone: "off", label: "Off", reason: raw.reason, isError: false };
  }
  const label = /host/i.test(raw.reason || "") ? "Waiting for host" : "Waiting for Discord";
  return { state: "waiting", tone: "waiting", label, reason: raw.reason, isError: false };
}

function renderStatus(status, enabled) {
  const view = statusView(status, enabled);
  bridgeEl.hidden = false;
  bridgeEl.textContent = view.label;
  bridgeEl.dataset.state = view.state;
  bridgeEl.dataset.tone = view.tone;

  const reason = view.reason;
  reasonEl.hidden = !reason;
  reasonEl.textContent = reason || "";
  reasonEl.setAttribute("role", view.isError ? "alert" : "status");
  reasonEl.setAttribute("aria-live", view.isError ? "assertive" : "polite");

  const activities = (status && status.activities) || {};
  for (const source of SOURCES) {
    const on = enabled[source] !== false;
    const activity = on ? activities[source] : null;
    const { title, detail } = !on
      ? { title: SOURCE_META[source].name + " off", detail: "" }
      : describeActivity(activity);
    const now = el(source + "-now");
    const line = el(source + "-detail");
    if (now) now.textContent = title;
    if (line) line.textContent = detail;
    const art = artEls.get(source);
    if (art) {
      const image = activity && activity.assets && activity.assets.large_image;
      if (typeof image === "string" && image) {
        art.setAttribute("src", image);
        art.hidden = false;
      } else {
        art.removeAttribute("src");
        art.hidden = true;
      }
    }
    const toggle = toggles.get(source);
    if (toggle) toggle.checked = on;
    const sourceStatusEl = el(source + "-status");
    if (sourceStatusEl) {
      const verb = source === "crunchy" ? "Watching" : "Listening";
      const hostState = status && status.hostSources && typeof status.hostSources[source] === "string"
        ? status.hostSources[source] : null;
      const bridgeState = status && status.bridgeState;
      const sourceState = bridgeState === "waiting" || bridgeState === "disconnected" ? bridgeState : hostState || bridgeState;
      sourceStatusEl.textContent = !on ? "Off"
        : sourceState === "connected" ? verb + " · Connected"
        : sourceState === "connecting" ? verb + " · Starting"
        : verb + " · Waiting";
    }
  }
}

async function render() {
  let stored = {};
  try {
    stored = (await chrome.storage.local.get([ENABLED_KEY, STATUS_KEY])) || {};
  } catch (_) {
    stored = {};
  }
  const map = stored[ENABLED_KEY];
  const enabled = {};
  for (const source of SOURCES) enabled[source] = resolveEnabled(map, source);
  const cached = statusForDisplay(stored[STATUS_KEY] || {});
  renderStatus(cached, enabled);
  renderStatus(await readStatus(cached), enabled);
}

for (const [source, toggle] of toggles) {
  if (!toggle) continue;
  toggle.addEventListener("change", async () => {
    const next = toggle.checked;
    bridgeEl.textContent = next ? "Starting" : "Off";
    bridgeEl.dataset.state = next ? "starting" : "off";
    bridgeEl.dataset.tone = next ? "starting" : "off";
    try {
      const stored = (await chrome.storage.local.get([ENABLED_KEY])) || {};
      const map = { ...stored[ENABLED_KEY] };
      map[source] = next;
      await chrome.storage.local.set({ [ENABLED_KEY]: map });
    } catch (_) {
      toggle.checked = !next;
    }
    await render();
  });
}

const openOptions = el("open-options");
if (openOptions) {
  openOptions.addEventListener("click", (event) => {
    event.preventDefault();
    chrome.runtime.openOptionsPage();
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes[STATUS_KEY] || changes[ENABLED_KEY])) void render();
});

void render();
