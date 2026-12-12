
import {
  DEFAULT_CLIENT_ID,
  DEFAULT_TRANSPORT,
  ENABLED_KEY,
  HOST_NAME,
  SOURCE_YOUTUBE_MUSIC,
  resolveEnabled,
  sourceForUrl,
} from "./config.js";
import { buildActivity, clampText, RATE_EPSILON, SAMPLE_SKEW_MS } from "./activity.js";
import {
  AVAILABILITY,
  BRIDGE,
  REASON,
  STATUS_KEY,
  bridgeStatusOf,
  classifyBridgeFailure,
  freshBridgeState,
} from "./bridge-status.js";

export const SOURCE = SOURCE_YOUTUBE_MUSIC;
export const SOURCES = Object.freeze([SOURCE_YOUTUBE_MUSIC]);

export const MAX_UPDATES = 5;
export const UPDATE_WINDOW_MS = 20000;
export const MIN_GAP_MS = 1500;
export const HARD_MIN_GAP_MS = 1000;
export const RATE_INTERVAL_MS = 2500;
export const TAB_TTL_MS = 30 * 60 * 1000;
export const PONG_TIMEOUT_MS = 10000;
export const ALARM_NAME = "ytmp-watchdog";
export const ALARM_PERIOD_MINUTES = 0.5;
export const BACKOFF_MIN_MS = 500;
export const BACKOFF_MAX_MS = 8000;
export const SESSION_TABS_KEY = "ytmpTabs";

const SENDABLE_BRIDGE_STATES = new Set([
  BRIDGE.CONNECTED,
  BRIDGE.CONNECTING,
  BRIDGE.WAITING,
]);


export function createCoalescingLimiter({
  send,
  max = MAX_UPDATES,
  windowMs = UPDATE_WINDOW_MS,
  minGapMs = MIN_GAP_MS,
  rateMinGapMs = RATE_INTERVAL_MS,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
}) {
  let sentAt = [];
  let lastSentAt = -Infinity;
  let pending = null;
  let hasPending = false;
  let pendingUrgent = false;
  let pendingOnSent = null;
  let timer = null;
  let floorMs = minGapMs;

  function nextSendAt(at) {
    const floor = pendingUrgent ? HARD_MIN_GAP_MS : Math.max(HARD_MIN_GAP_MS, floorMs);
    const afterGap = lastSentAt + floor;
    if (sentAt.length >= max) return Math.max(afterGap, sentAt[0] + windowMs);
    return afterGap;
  }

  function useFloor(rateScaled) {
    const next = Math.max(HARD_MIN_GAP_MS, rateScaled ? rateMinGapMs : minGapMs);
    if (next === floorMs) return;
    floorMs = next;
    if (timer !== null && hasPending) {
      cancel(timer);
      const at = now();
      timer = schedule(flush, Math.max(1, nextSendAt(at) - at));
    }
  }

  function emit(payload, at) {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    pending = null;
    hasPending = false;
    pendingUrgent = false;
    sentAt.push(at);
    lastSentAt = at;
    const onSent = pendingOnSent;
    pendingOnSent = null;
    try {
      send(payload);
    } catch {
    }
    if (onSent) onSent();
  }

  function flush() {
    timer = null;
    if (!hasPending) return;
    const at = now();
    sentAt = sentAt.filter((t) => at - t < windowMs);
    const floor = pendingUrgent ? HARD_MIN_GAP_MS : Math.max(HARD_MIN_GAP_MS, floorMs);
    if (sentAt.length >= max || at - lastSentAt < floor) {
      timer = schedule(flush, Math.max(1, nextSendAt(at) - at));
      return;
    }
    emit(pending, at);
  }

  return {
    push(payload, { urgent = false, force = false, rateScaled = false, onSent = null } = {}) {
      useFloor(rateScaled);
      const at = now();
      pending = payload;
      hasPending = true;
      pendingUrgent = urgent;
      pendingOnSent = onSent;
      sentAt = sentAt.filter((t) => at - t < windowMs);
      const gapOpen = at - lastSentAt >= (urgent || force ? HARD_MIN_GAP_MS : floorMs);
      const room = sentAt.length < max;
      if (room && gapOpen) {
        emit(payload, at);
        return;
      }
      if (urgent && timer !== null) {
        cancel(timer);
        timer = schedule(flush, Math.max(1, nextSendAt(at) - at));
      } else if (timer === null) {
        timer = schedule(flush, Math.max(1, nextSendAt(at) - at));
      }
    },
    cancelPending() {
      pending = null;
      hasPending = false;
      pendingUrgent = false;
      pendingOnSent = null;
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
    },
    reset() {
      sentAt = [];
      lastSentAt = -Infinity;
      pending = null;
      hasPending = false;
      pendingUrgent = false;
      pendingOnSent = null;
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
    },
    get pending() {
      return pending;
    },
    get hasPending() {
      return hasPending;
    },
  };
}

function activityIdentity(activity) {
  const line = (value) => (typeof value === "string" && value ? value : null);
  if (!activity || typeof activity !== "object") return JSON.stringify([null, null, null]);
  const assets = activity.assets && typeof activity.assets === "object" ? activity.assets : {};
  return JSON.stringify([line(activity.details), line(activity.state), line(assets.large_text)]);
}

export function pickBestTab(entries) {
  const list = (Array.isArray(entries) ? entries : [...(entries?.values?.() ?? [])]).filter(
    (entry) => entry && entry.state && clampText(entry.state.title)
  );
  if (!list.length) return null;
  const rank = (entry) => (entry.state.paused === false ? 2 : 1);
  const stamp = (entry) => entry.rankAt ?? entry.at ?? 0;
  list.sort((a, b) => {
    const byRank = rank(b) - rank(a);
    if (byRank !== 0) return byRank;
    return stamp(b) - stamp(a);
  });
  return list[0] ?? null;
}

export function isRateScaled(state) {
  const rate = state && typeof state === "object" ? state.playbackRate : undefined;
  if (typeof rate !== "number" || !Number.isFinite(rate)) return false;
  return Math.abs(rate - 1) > RATE_EPSILON;
}

export function rateBiasMs(state) {
  if (!isRateScaled(state)) return 0;
  const limit = RATE_INTERVAL_MS / 2;
  const bias = Math.max(-limit, Math.min(limit, (1 - state.playbackRate) * limit));
  const position = Number(state.position);
  if (!Number.isFinite(position)) return bias;
  const played = Math.floor(Math.max(0, position)) * 1000;
  return Math.max(-played, Math.min(played, bias));
}

export function sampleAt(entry, fallback = 0) {
  if (!entry || typeof entry !== "object") return fallback;
  const sampled = entry.state ? entry.state.at : undefined;
  if (typeof sampled === "number" && Number.isFinite(sampled)) {
    if (sampled > fallback) return fallback;
    return sampled - fallback <= SAMPLE_SKEW_MS ? sampled : fallback;
  }
  const reported = entry.at;
  if (typeof reported === "number" && Number.isFinite(reported)) return reported;
  return fallback;
}

export function isPongOverdue(lastPingAt, lastPongAt, now = Date.now(), timeoutMs = PONG_TIMEOUT_MS) {
  if (!Number.isFinite(lastPingAt) || lastPingAt <= 0) return false;
  if (Number.isFinite(lastPongAt) && lastPongAt >= lastPingAt) return false;
  return now - lastPingAt >= timeoutMs;
}

function stalePresenceOf(storedStatus) {
  const activities =
    storedStatus && typeof storedStatus === "object" ? storedStatus.activities : null;
  if (!activities || typeof activities !== "object" || Array.isArray(activities)) return false;
  const entry = activities[SOURCE_YOUTUBE_MUSIC];
  return Boolean(entry) && typeof entry === "object" && !Array.isArray(entry);
}


export function createWorker({
  chrome: api,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
} = {}) {
  const tabs = new Map();
  let desired = null;
  let hasDesired = false;
  let desiredRateScaled = false;
  let lastSent = "null";
  let lastSentTimed = false;
  let publishedIdentity = null;
  let limiter = null;

  let sequence = 0;
  let port = null;
  let portDisconnectHandler = null;
  const clientId = DEFAULT_CLIENT_ID;
  const transportPreference = DEFAULT_TRANSPORT;
  let chosenTransport = null;
  let enabled = true;
  let staleMusic = false;
  let bridgeState = BRIDGE.IDLE;
  let availability = AVAILABILITY.UNKNOWN;
  let reason = null;
  let reasonKind = null;
  let detail = null;
  let hostSources = {};
  let hungCount = 0;
  let backoffMs = BACKOFF_MIN_MS;
  let reconnectTimer = null;
  let lastPingAt = 0;
  let lastPongAt = 0;
  let lastPersisted = "";
  let lastTabsJson = "";
  let restorePromise = null;
  let restored = false;
  let tabsReadable = true;


  function status() {
    const at = now();
    return {
      bridgeState: freshBridgeState(bridgeState, lastPongAt, at),
      availability,
      reason,
      reasonKind,
      detail,
      transportPreference,
      transport: chosenTransport,
      activities: { [SOURCE_YOUTUBE_MUSIC]: desired },
      hostSources,
      updatedAt: at,
    };
  }

  function persist() {
    const payload = status();
    const { updatedAt: _drop, ...stable } = payload;
    const key = JSON.stringify(stable);
    if (key === lastPersisted) return;
    lastPersisted = key;
    const writes = [];
    try {
      if (api.storage?.session) writes.push(api.storage.session.set({ [STATUS_KEY]: payload }));
      if (api.storage?.local) writes.push(api.storage.local.set({ [STATUS_KEY]: payload }));
    } catch {
    }
    for (const write of writes) {
      if (write && typeof write.catch === "function") write.catch(() => {});
    }
  }

  function setBridge(state, nextDetail = null, extra = {}) {
    bridgeState = state;
    detail = nextDetail;
    if (extra.availability !== undefined) availability = extra.availability;
    if (extra.reason !== undefined) reason = extra.reason;
    if (extra.reasonKind !== undefined) reasonKind = extra.reasonKind;
    persist();
  }

  function applyFailure(text, options = {}) {
    const verdict = classifyBridgeFailure(text, options);
    setBridge(verdict.bridgeState, verdict.detail || text || null, {
      availability: verdict.availability,
      reason: verdict.reason,
      reasonKind: verdict.kind,
    });
    if (verdict.kind === REASON.HUNG) hungCount += 1;
    else hungCount = 0;
    return verdict;
  }


  function snapshotTabs() {
    const out = {};
    for (const [tabId, entry] of tabs) {
      out[tabId] = { state: entry.state, at: entry.at, rankAt: entry.rankAt };
    }
    return { [SOURCE_YOUTUBE_MUSIC]: out };
  }

  function persistTabs() {
    if (!restored || !tabsReadable || !api.storage?.session) return;
    const snapshot = snapshotTabs();
    const json = JSON.stringify(snapshot);
    if (json === lastTabsJson) return;
    lastTabsJson = json;
    try {
      const write = api.storage.session.set({ [SESSION_TABS_KEY]: snapshot });
      if (write && typeof write.catch === "function") write.catch(() => {});
    } catch {
    }
  }

  function hydrateTabs(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const bucket = raw[SOURCE_YOUTUBE_MUSIC];
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return false;
    let restoredAny = false;
    for (const [key, entry] of Object.entries(bucket)) {
      const tabId = Number(key);
      if (!Number.isInteger(tabId) || tabId < 0) continue;
      if (!entry || typeof entry !== "object") continue;
      if (!entry.state || typeof entry.state !== "object") continue;
      const at = Number(entry.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const rankAtRaw = Number(entry.rankAt);
      const rankAt = Number.isFinite(rankAtRaw) ? rankAtRaw : at;
      const existing = tabs.get(tabId);
      if (existing && existing.at >= at) continue;
      tabs.set(tabId, { state: entry.state, at, rankAt, restored: true });
      restoredAny = true;
    }
    return restoredAny;
  }

  function restore() {
    if (restorePromise) return restorePromise;
    restorePromise = (async () => {
      try {
        if (!api.storage?.session) return false;
        const stored = await api.storage.session.get(SESSION_TABS_KEY);
        return hydrateTabs(stored ? stored[SESSION_TABS_KEY] : null);
      } catch {
        tabsReadable = false;
        return false;
      } finally {
        restored = true;
      }
    })();
    return restorePromise;
  }


  function dropPort() {
    if (!port) return;
    const dying = port;
    port = null;
    const disconnectHandler = portDisconnectHandler;
    portDisconnectHandler = null;
    chosenTransport = null;
    try {
      dying.onMessage.removeListener(onNativeMessage);
    } catch {
    }
    try {
      dying.onDisconnect.removeListener(disconnectHandler);
    } catch {
    }
    try {
      dying.disconnect();
    } catch {
    }
  }

  function post(message) {
    if (!port) return false;
    try {
      port.postMessage(message);
      return true;
    } catch (error) {
      detail = String((error && error.message) || error);
      dropPort();
      scheduleReconnect();
      return false;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null || !enabled) return;
    const delay = backoffMs;
    backoffMs = Math.min(BACKOFF_MAX_MS, Math.round(backoffMs * 1.6));
    reconnectTimer = schedule(() => {
      reconnectTimer = null;
      ensurePort();
    }, delay);
  }

  function onNativeMessage(message) {
    if (!message || typeof message !== "object") return;
    lastPongAt = now();

    if (message.t === "status") {
      if (message.sources && typeof message.sources === "object") hostSources = message.sources;
      const next = bridgeStatusOf(
        { bridgeState, lastError: detail, availability, reason, reasonKind, transport: chosenTransport },
        message,
        hungCount
      );
      if (next.transport !== null) chosenTransport = next.transport;
      if (next.bridgeState === BRIDGE.CONNECTED) {
        backoffMs = BACKOFF_MIN_MS;
        hungCount = 0;
        setBridge(BRIDGE.CONNECTED, null, {
          availability: AVAILABILITY.AVAILABLE,
          reason: null,
          reasonKind: null,
        });
        if (limiter) limiter.reset();
        push(true);
      } else {
        setBridge(next.bridgeState, next.lastError, {
          availability: next.availability,
          reason: next.reason,
          reasonKind: next.reasonKind,
        });
      }
      return;
    }

    if (message.t === "ack") {
      if (message.ok) {
        backoffMs = BACKOFF_MIN_MS;
        hungCount = 0;
        if (bridgeState !== BRIDGE.CONNECTED) {
          setBridge(BRIDGE.CONNECTED, null, {
            availability: AVAILABILITY.AVAILABLE,
            reason: null,
            reasonKind: null,
          });
        }
        push(false);
      } else {
        const text =
          typeof message.error === "string" && message.error ? message.error : "activity not delivered";
        const verdict = classifyBridgeFailure(text, { reason: message.reason });
        setBridge(verdict.bridgeState, text, {
          availability: verdict.availability,
          reason: verdict.reason,
          reasonKind: verdict.kind,
        });
      }
      return;
    }

    if (message.t === "pong") {
      backoffMs = BACKOFF_MIN_MS;
      hungCount = 0;
    }
  }

  function onPortDisconnect(owner) {
    if (port !== owner) return;
    const message = api.runtime?.lastError?.message;
    dropPort();
    if (limiter) limiter.cancelPending();
    applyFailure(message || "native host disconnected");
    scheduleReconnect();
  }

  function ensurePort() {
    if (port) return;
    if (!enabled) {
      setBridge(BRIDGE.IDLE, null, {
        availability: AVAILABILITY.UNKNOWN,
        reason: null,
        reasonKind: null,
      });
      return;
    }
    let fresh;
    try {
      fresh = api.runtime.connectNative(HOST_NAME);
    } catch (error) {
      applyFailure(String((error && error.message) || error));
      scheduleReconnect();
      return;
    }
    port = fresh;
    port.onMessage.addListener(onNativeMessage);
    portDisconnectHandler = () => onPortDisconnect(fresh);
    port.onDisconnect.addListener(portDisconnectHandler);
    setBridge(BRIDGE.CONNECTING, null, {
      availability: AVAILABILITY.UNKNOWN,
      reason: null,
      reasonKind: null,
    });
    post({ t: "hello", clientId, version: 1, transport: transportPreference });
  }


  function clearPresence() {
    if (!port) return;
    limiterFor().push(null, { force: true, onSent: () => { if (!enabled) dropPort(); } });
  }

  function setEnabled(next) {
    enabled = next;
    if (enabled) {
      reconnect();
      return;
    }
    clearPresence();
    if (reconnectTimer !== null) {
      cancel(reconnectTimer);
      reconnectTimer = null;
    }
    if (!limiter || !limiter.hasPending) dropPort();
    setBridge(BRIDGE.IDLE, null, {
      availability: AVAILABILITY.UNKNOWN,
      reason: null,
      reasonKind: null,
    });
  }


  function deliver(activity) {
    const id = `${SOURCE_YOUTUBE_MUSIC}:${++sequence}`;
    if (post({ t: "activity", source: SOURCE_YOUTUBE_MUSIC, id, activity })) {
      lastSent = JSON.stringify(activity);
      lastSentTimed = Boolean(activity && activity.timestamps);
      publishedIdentity = activityIdentity(activity);
    }
  }

  function limiterFor() {
    if (!limiter) {
      limiter = createCoalescingLimiter({
        send: (activity) => deliver(activity),
        now,
        schedule,
        cancel,
      });
    }
    return limiter;
  }

  function push(force = false, urgent = false) {
    if (!hasDesired) return;
    const json = JSON.stringify(desired);
    if (!force && lastSent === json) {
      if (limiter) limiter.cancelPending();
      return;
    }
    if (!port && reconnectTimer === null) ensurePort();
    if (!port || !SENDABLE_BRIDGE_STATES.has(bridgeState)) return;
    limiterFor().push(desired, { urgent, force, rateScaled: desiredRateScaled });
  }

  function pruneStale(map, at) {
    for (const [tabId, entry] of map) {
      if (at - entry.at > TAB_TTL_MS) map.delete(tabId);
    }
  }

  function playingEntries() {
    return [...tabs.values()].filter(
      (entry) => !entry.restored && entry.state && entry.state.paused === false
    );
  }

  function recompute() {
    pruneStale(tabs, now());
    persistTabs();
    const best = pickBestTab(playingEntries());
    const sample = best ? sampleAt(best, best.at) : 0;
    const bias = best ? rateBiasMs(best.state) : 0;
    const anchor = sample + bias;
    const rateScaled = Boolean(best) && isRateScaled(best.state);
    desired = best
      ? buildActivity(bias ? { ...best.state, at: anchor } : best.state, anchor)
      : null;
    hasDesired = true;
    desiredRateScaled = rateScaled;
    persist();
    const gainedTiming = Boolean(desired && desired.timestamps) && !lastSentTimed;
    push(false, activityIdentity(desired) !== publishedIdentity || gainedTiming);
  }

  function clearSource() {
    desired = null;
    hasDesired = true;
    persist();
    push(true);
  }


  function handleState(message, sender) {
    if (!api) return;
    const tab = sender && sender.tab;
    if (!tab || tab.id === undefined) return;
    if (sender.id !== api.runtime.id) return;
    if (sender.frameId !== undefined && sender.frameId !== 0) return;
    if (message.source !== SOURCE_YOUTUBE_MUSIC) return;
    const state = message.state;
    if (!state || typeof state !== "object") return;
    const url = typeof state.pageUrl === "string" && state.pageUrl ? state.pageUrl : tab.url;
    if (sourceForUrl(url) !== SOURCE_YOUTUBE_MUSIC) return;

    const at = now();
    tabs.set(tab.id, { state, at, rankAt: at });
    recompute();
  }

  function handleGone(_message, sender) {
    if (!api) return;
    const tab = sender && sender.tab;
    if (!tab || tab.id === undefined) return;
    if (sender.id !== api.runtime.id) return;
    if (sender.frameId !== undefined && sender.frameId !== 0) return;
    if (!tabs.delete(tab.id)) return;
    recompute();
  }

  function handleTabRemoved(tabId) {
    if (tabs.delete(tabId)) recompute();
  }

  function handleAlarm(alarm) {
    if (!alarm || alarm.name !== ALARM_NAME) return;
    if (!restored) {
      void restore().then(() => handleAlarm(alarm));
      return;
    }
    if (!port) {
      ensurePort();
    } else if (bridgeState === BRIDGE.CONNECTED) {
      if (isPongOverdue(lastPingAt, lastPongAt, now())) {
        dropPort();
        applyFailure("native host pong timeout", { retries: hungCount + 1 });
        scheduleReconnect();
      } else if (post({ t: "ping" })) {
        lastPingAt = now();
      }
    }
    recompute();
  }

  function handleStorageChange(changes, area) {
    if (area !== "local" || !changes) return;
    if (changes[ENABLED_KEY]) {
      const next = resolveEnabled(changes[ENABLED_KEY].newValue);
      if (next !== enabled) setEnabled(next);
    }
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || typeof message !== "object") return false;
    switch (message.t) {
      case "ytmp-state":
        handleState(message, sender);
        return false;
      case "ytmp-gone":
        handleGone(message, sender);
        return false;
      case "ytmp-get-status":
        if (typeof sendResponse === "function") sendResponse(status());
        return false;
      default:
        return false;
    }
  }


  function reconnect() {
    if (!enabled) return;
    dropPort();
    lastSent = undefined;
    if (limiter) limiter.reset();
    backoffMs = BACKOFF_MIN_MS;
    if (reconnectTimer !== null) {
      cancel(reconnectTimer);
      reconnectTimer = null;
    }
    ensurePort();
    push(true);
  }

  async function loadConfig() {
    let stored = null;
    try {
      stored = await api.storage.local.get([ENABLED_KEY, STATUS_KEY]);
    } catch {
      stored = null;
    }
    enabled = resolveEnabled(stored && stored[ENABLED_KEY]);
    staleMusic = stalePresenceOf(stored && stored[STATUS_KEY]);
  }

  function armWatchdog() {
    if (!api.alarms) return;
    const create = () => {
      try {
        api.alarms.create(ALARM_NAME, {
          periodInMinutes: ALARM_PERIOD_MINUTES,
          delayInMinutes: ALARM_PERIOD_MINUTES,
        });
      } catch {
      }
    };
    try {
      const getter = api.alarms.get;
      if (typeof getter !== "function") {
        create();
        return;
      }
      const probed = getter.call(api.alarms, ALARM_NAME);
      if (probed && typeof probed.then === "function") {
        probed.then((existing) => {
          if (!existing) create();
        }, create);
        return;
      }
      getter.call(api.alarms, ALARM_NAME, (existing) => {
        if (!existing) create();
      });
    } catch {
    }
  }

  async function start() {
    await loadConfig();
    await restore();
    armWatchdog();
    if (enabled) ensurePort();
    if (playingEntries().length) recompute();
    else if (staleMusic) clearSource();
    staleMusic = false;
  }

  return {
    status,
    start,
    handleMessage,
    handleState,
    handleGone,
    handleTabRemoved,
    handleAlarm,
    handleStorageChange,
  };
}

export function wire(worker, api) {
  api.runtime.onMessage.addListener((message, sender, sendResponse) =>
    worker.handleMessage(message, sender, sendResponse)
  );
  if (api.tabs?.onRemoved) {
    api.tabs.onRemoved.addListener((tabId) => worker.handleTabRemoved(tabId));
  }
  if (api.alarms?.onAlarm) {
    api.alarms.onAlarm.addListener((alarm) => worker.handleAlarm(alarm));
  }
  if (api.storage?.onChanged) {
    api.storage.onChanged.addListener((changes, area) => worker.handleStorageChange(changes, area));
  }
  return worker;
}

const chromeApi = typeof globalThis.chrome !== "undefined" ? globalThis.chrome : null;

export const hasChrome = Boolean(
  chromeApi && chromeApi.runtime && typeof chromeApi.runtime.connectNative === "function"
);

if (hasChrome) {
  const worker = createWorker({ chrome: chromeApi });
  wire(worker, chromeApi);
  worker.start();
}
