
import { SOURCE_YOUTUBE_MUSIC, resolveEnabled } from "./config.js";
import { STATUS_KEY, presentStatus } from "./bridge-status.js";

const el = (id) => document.getElementById(id);

const bridgeEl = el("bridge");
const reasonEl = el("reason");
const enabledEl = el("enabled");

function describeActivity(activity) {
  if (!activity || typeof activity !== "object") return { title: "Nothing playing", detail: "" };
  const title = typeof activity.details === "string" && activity.details ? activity.details : "Listening";
  const rawState = typeof activity.state === "string" ? activity.state : "";
  const detail =
    rawState && rawState.toLowerCase() !== title.toLowerCase() ? rawState : "";
  return { title, detail };
}

function renderStatus(status, enabled) {
  const view = presentStatus(status);
  enabledEl.checked = enabled;

  bridgeEl.textContent = enabled ? view.label : "Off";
  bridgeEl.dataset.state = enabled ? view.state : "idle";
  bridgeEl.dataset.tone = !enabled
    ? "off"
    : view.isError
      ? "error"
      : view.state === "connected"
        ? "connected"
        : "waiting";

  const reason = enabled ? view.reason : null;
  reasonEl.hidden = !reason;
  reasonEl.textContent = reason || "";
  reasonEl.setAttribute("role", view.isError ? "alert" : "status");
  reasonEl.setAttribute("aria-live", view.isError ? "assertive" : "polite");

  const activities = (status && status.activities) || {};
  const { title, detail } = !enabled
    ? { title: "Presence off", detail: "" }
    : describeActivity(activities[SOURCE_YOUTUBE_MUSIC]);
  const titleEl = el(`${SOURCE_YOUTUBE_MUSIC}-activity`);
  const detailEl = el(`${SOURCE_YOUTUBE_MUSIC}-detail`);
  if (titleEl) titleEl.textContent = title;
  if (detailEl) detailEl.textContent = detail;
}

function ask(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        void chrome.runtime.lastError;
        resolve(response || null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function readStatus() {
  const live = await ask({ t: "ytmp-get-status" });
  if (live) return live;
  try {
    const stored = await chrome.storage.local.get([STATUS_KEY]);
    return (stored && stored[STATUS_KEY]) || {};
  } catch {
    return {};
  }
}

async function render() {
  let stored = {};
  try {
    stored = (await chrome.storage.local.get(["enabled"])) || {};
  } catch {
    stored = {};
  }
  renderStatus((await readStatus()) || {}, resolveEnabled(stored.enabled));
}

enabledEl.addEventListener("change", async () => {
  const next = enabledEl.checked;
  bridgeEl.textContent = next ? "Waiting" : "Off";
  bridgeEl.dataset.state = next ? "connecting" : "idle";
  bridgeEl.dataset.tone = next ? "waiting" : "off";
  try {
    await chrome.storage.local.set({ enabled: next });
  } catch {
    enabledEl.checked = !next;
  }
  await render();
});

const openOptions = el("open-options");
if (openOptions) {
  openOptions.addEventListener("click", (event) => {
    event.preventDefault();
    chrome.runtime.openOptionsPage();
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[STATUS_KEY] || changes.enabled) void render();
});

void render();
