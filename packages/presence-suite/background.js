/**
 * presence-suite - MV3 service worker (module).
 *
 * One native port, one shared send budget, two independent sources. Tab state
 * is kept per source so a Crunchyroll iframe merge can never overwrite a
 * YouTube Music tab. The status payload carries a per-source activities map and
 * the host's per-source bridge map. Messages are presence-state / presence-gone
 * / presence-get-status - new names that cannot collide with the older
 * single-site extensions' message kinds.
 *
 * Pure helpers are exported so tests can import this file without a chrome
 * global; createWorker takes the API object. Identity comes from config.js,
 * activity rules from activity.js and sources/crunchy/activity.js, status copy
 * from bridge-status.js. A total seen once is cached locally (TOTALS_KEY) and
 * reused on a cold sample so the first card is timed; a live total wins only
 * with ownership evidence, else the remembered one drives the outgoing card.
 */

import {
  CLOCK_MINIMAL,
  DEFAULT_CLIENT_ID,
  DEFAULT_TRANSPORT,
  DEBUG_KEY,
  DEBUG_LOG_KEY,
  DEBUG_LOG_MAX,
  DEBUG_LOG_VIEW,
  clientIdKey,
  clientIdToPersist,
  ENABLED_KEY,
  HOST_NAME,
  LISTEN_SESSION_KEY,
  SETTINGS_KEY,
  SOURCES,
  SOURCE_CRUNCHY,
  SOURCE_YOUTUBE_MUSIC,
  STATUS_KEY,
  TABS_KEY,
  TOTALS_KEY,
  enabledMap,
  resolveEnabled,
  resolveSettings,
  sourceForUrl,
} from "./config.js";
import {
  AVAILABILITY,
  BRIDGE,
  REASON,
  bridgeStatusOf,
  classifyBridgeFailure,
} from "./bridge-status.js";
import {
  RATE_EPSILON,
  SAMPLE_SKEW_MS,
  buildActivity as buildYoutube,
  clampText as clampYoutube,
} from "./activity.js";
import { buildActivity as buildCrunchy } from "./sources/crunchy/activity.js";
import {
  applyGoneToEntry,
  isTrustedFrameUrl,
  mergeFrame,
  isEligible,
  resolveTab,
} from "./sources/crunchy/frame-merge.js";

export const ALARM_NAME = "presence-watchdog";
export const ALARM_PERIOD_MINUTES = 0.5;
export const TAB_TTL_MS = 30 * 60 * 1000;
export const RESTORED_TTL_MS = 5 * 60 * 1000;
export const WINNER_FRESH_MS = 1500;
export const PONG_TIMEOUT_MS = 10000;
/** No connected ack for an IPC hello within this window retries hello over arRPC. */
export const HELLO_FALLBACK_MS = PONG_TIMEOUT_MS;
/** An unchanged stored status rewrites only on the watchdog touch or after this age; a changed write stamps now. */
export const STATUS_TOUCH_MS = 20000;
export const MAX_UPDATES = 5;
export const UPDATE_WINDOW_MS = 20000;
export const MIN_GAP_MS = 1000;
/** Playback rates off 1x are re-anchored on this cadence. */
export const RATE_INTERVAL_MS = 2500;
/** Minimal mode keeps one listening clock across songs; this is the stop window. */
export const LISTEN_GRACE_MS = 30_000;
/** Past this idle window the last card is cleared, not left as a paused look. */
export const IDLE_CLEAR_MS = 300_000;
/**
 * A continuing play refreshes the stored last-seen stamp at most this often.
 * Transitions (play start, pause, anchor clear) still write immediately, and
 * the 10 s grace absorbs the staleness so a reload mid-track keeps the clock.
 */
export const LISTEN_PERSIST_INTERVAL_MS = 5000;
/**
 * A playhead this close to the start proves a fresh play. Mirrors the
 * content script's FRESH_POSITION_SECONDS hold-gate evidence.
 */
export const FRESH_POSITION_SECONDS = 2;
export const MIN_HANDOVER_TOTAL_SECONDS = 10;
/**
 * Cap on remembered totals; least recently remembered entries go first.
 * ~80 bytes per entry x 1000 = ~80 KB against chrome.storage.local's 10 MB
 * quota, so the cap needs no unlimitedStorage permission and stays the bound.
 */
export const TOTALS_MAX_ENTRIES = 1000;
/** A play is a session: a new key, or this much time after the last one. */
export const TOTALS_SESSION_GAP_MS = 10 * 60 * 1000;
/**
 * score = plays * 0.5 ** (ageDays / 90). Relistening beats mere recency, yet an
 * abandoned favourite still decays below current listening.
 */
export const TOTALS_HALF_LIFE_DAYS = 90;
/** At most one local-storage write of the totals map per this interval. */
export const TOTALS_WRITE_INTERVAL_MS = 5000;
/**
 * A timed card whose end passed this long ago cannot still be playing: a live
 * player turns the page or loops and reports, and a stopped one has no pair.
 * Kept as a grace so a report in flight at the boundary still lands first.
 */
export const EXPIRED_CARD_GRACE_MS = 30_000;

/**
 * True for a card that carries an end well in the past. Minimal and paused
 * cards carry no end, so they are never expired; a live mid-song pair is not
 * either. The worker drops such a card instead of storing presence a host
 * would refuse to replay and Discord would freeze at the end.
 */
export function isExpiredCard(card, at, graceMs = EXPIRED_CARD_GRACE_MS) {
  const timestamps = card && typeof card === "object" ? card.timestamps : null;
  if (!timestamps || typeof timestamps !== "object") return false;
  const end = Number(timestamps.end);
  if (!Number.isFinite(end) || end <= 0) return false;
  return end * 1000 + graceMs < at;
}
export const BACKOFF_MIN_MS = 500;
export const BACKOFF_MAX_MS = 8000;
export const SOURCE_LIST = SOURCES;

/** States in which a desired activity may be handed to the host. */
const SENDABLE = new Set([BRIDGE.CONNECTED, BRIDGE.CONNECTING, BRIDGE.WAITING]);

/**
 * At most `max` frames per `windowMs`, with `minGapMs` between any two
 * sends. A newer ordinary payload replaces the pending one; a clear is
 * queued and sent in turn. Force and urgent never bypass either limit.
 */
export function createCoalescingLimiter({
  send,
  max = MAX_UPDATES,
  windowMs = UPDATE_WINDOW_MS,
  minGapMs = MIN_GAP_MS,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
}) {
  let sentAt = [];
  let lastSentAt = -Infinity;
  let pending = null;
  let hasPending = false;
  const clears = [];
  let timer = null;
  let lastFlushAt = -Infinity;

  function isClear(payload) {
    return Boolean(payload) && typeof payload === "object" && payload.activity === null;
  }

  function hasQueued() {
    return hasPending || clears.length > 0;
  }

  function queuedForSource(source) {
    const out = [];
    for (const payload of clears) {
      if (payload && typeof payload === "object" && payload.source === source) out.push(payload);
    }
    if (hasPending && pending && typeof pending === "object" && pending.source === source) out.push(pending);
    return out;
  }

  function nextSendAt(at) {
    const afterGap = lastSentAt + minGapMs;
    if (sentAt.length >= max) return Math.max(afterGap, sentAt[0] + windowMs);
    return afterGap;
  }

  function emit(payload, at) {
    if (timer !== null) { cancel(timer); timer = null; }
    sentAt.push(at);
    lastSentAt = at;
    try { send(payload); } catch (_) {}
  }

  function take() {
    if (clears.length) return clears.shift();
    if (!hasPending) return undefined;
    const payload = pending;
    pending = null;
    hasPending = false;
    return payload;
  }

  function arm(at) {
    if (timer === null) timer = schedule(flush, Math.max(1, nextSendAt(at) - at));
  }

  function flush() {
    timer = null;
    if (!hasQueued()) return;
    const at = now();
    if (at === lastFlushAt) return;
    lastFlushAt = at;
    sentAt = sentAt.filter((t) => at - t < windowMs);
    if (sentAt.length >= max || at - lastSentAt < minGapMs) { arm(at); return; }
    const payload = take();
    if (payload === undefined) return;
    emit(payload, at);
    if (hasQueued()) arm(at);
  }

  return {
    push(payload) {
      const at = now();
      sentAt = sentAt.filter((t) => at - t < windowMs);
      if (isClear(payload)) {
        // A clear supersedes any queued-but-unemitted card for its own source:
        // per-source order is monotonic, so the older card must never be
        // emitted after the clear that replaced it.
        if (hasPending && pending && typeof pending === "object" && pending.source === payload.source) {
          pending = null;
          hasPending = false;
        }
        clears.push(payload);
      } else { pending = payload; hasPending = true; }
      if (sentAt.length < max && at - lastSentAt >= minGapMs) {
        const next = take();
        if (next !== undefined) {
          emit(next, at);
          if (hasQueued()) arm(at);
        }
        return;
      }
      arm(at);
    },
    cancelPending() {
      pending = null;
      hasPending = false;
      clears.length = 0;
      if (timer !== null) { cancel(timer); timer = null; }
    },
    cancelFor(source) {
      if (hasPending && pending && typeof pending === "object" && pending.source === source) {
        pending = null;
        hasPending = false;
      }
      for (let i = clears.length - 1; i >= 0; i -= 1) {
        const payload = clears[i];
        if (payload && typeof payload === "object" && payload.source === source) clears.splice(i, 1);
      }
      if (!hasQueued()) {
        if (timer !== null) { cancel(timer); timer = null; }
        return;
      }
      if (timer === null) arm(now());
    },
    queuedFor(source) {
      return queuedForSource(source);
    },
    reset() {
      sentAt = [];
      lastSentAt = -Infinity;
      lastFlushAt = -Infinity;
      pending = null;
      hasPending = false;
      clears.length = 0;
      if (timer !== null) { cancel(timer); timer = null; }
    },
    get pending() { return pending; },
    get hasPending() { return hasQueued(); },
  };
}

/** Playing beats paused, newest report wins; unshowable titles never win. */
export function pickBestYoutubeTab(entries) {
  const list = (Array.isArray(entries) ? entries : [...(entries?.values?.() ?? [])]).filter(
    (entry) => entry && entry.state && clampYoutube(entry.state.title)
  );
  if (!list.length) return null;
  const rank = (entry) => (entry.state.paused === false ? 2 : 1);
  const stamp = (entry) => entry.rankAt ?? entry.at ?? 0;
  list.sort((a, b) => (rank(b) - rank(a)) || (stamp(b) - stamp(a)));
  return list[0] || null;
}

/** A ping awaiting its pong past the window means the bridge is hung. */
export function isPongOverdue(lastPingAt, lastPongAt, at, timeoutMs = PONG_TIMEOUT_MS) {
  if (!Number.isFinite(lastPingAt) || lastPingAt <= 0) return false;
  if (Number.isFinite(lastPongAt) && lastPongAt >= lastPingAt) return false;
  return at - lastPingAt >= timeoutMs;
}

/**
 * A finite rate more than RATE_EPSILON from 1. Missing or junk means 1x: an
 * absent field must never change the cadence or the anchor by itself.
 */
export function isRateScaled(state) {
  const rate = state && typeof state === "object" ? state.playbackRate : undefined;
  if (typeof rate !== "number" || !Number.isFinite(rate)) return false;
  return Math.abs(rate - 1) > RATE_EPSILON;
}

/**
 * Anchor offset for a non-1x sample: half a rate interval of drift, negated,
 * so the error straddles the truth instead of always lagging. Discord counts
 * elapsed in wall time and carries no rate. Clamped to half the interval and
 * to what has already played, so a track at 0:00 still reads 0:00.
 */
export function rateBiasMs(state) {
  if (!isRateScaled(state)) return 0;
  const limit = RATE_INTERVAL_MS / 2;
  const bias = Math.max(-limit, Math.min(limit, (1 - state.playbackRate) * limit));
  const position = Number(state.position);
  if (!Number.isFinite(position)) return bias;
  const played = Math.floor(Math.max(0, position)) * 1000;
  return Math.max(-played, Math.min(played, bias));
}

/**
 * The instant a sample was taken: its state.at when finite and no more than
 * SAMPLE_SKEW_MS ahead of the stored receipt fallback, else that fallback. A
 * stored fallback keeps a rejected stamp from drifting with every rebuild; a
 * future stamp would put the card's bar in the future.
 */
export function sampleAt(entry, fallback = 0) {
  if (!entry || typeof entry !== "object") return fallback;
  const sampled = entry.state ? entry.state.at : undefined;
  if (typeof sampled === "number" && Number.isFinite(sampled)) {
    return sampled - fallback <= SAMPLE_SKEW_MS ? sampled : fallback;
  }
  const reported = entry.at;
  if (typeof reported === "number" && Number.isFinite(reported)) return reported;
  return fallback;
}

/**
 * Read a stored listening session field by field. A junk record is dropped as
 * a whole; a missing or junk individual field is tolerated, so a partial
 * record still keeps whatever anchor or idle stamp it has.
 */
export function readListenSession(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const clean = (value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const anchorMs = clean(raw.anchorMs);
  const lastSeenMs = clean(raw.lastSeenMs);
  const pausedAtMs = clean(raw.pausedAtMs);
  if (anchorMs === null && lastSeenMs === null && pausedAtMs === null) return null;
  return { anchorMs, lastSeenMs, pausedAtMs };
}

/** Build the worker around a chrome-like API object. */
export function createWorker({
  chrome: api,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
} = {}) {
  const tabs = new Map(SOURCES.map((source) => [source, new Map()]));
  const enabled = enabledMap(null);
  let settings = resolveSettings(null);
  let debugTiming = false;
  let clientIds = {};
  /**
   * storage.local[LISTEN_SESSION_KEY] is the authority for the minimal clock.
   * It outlives the worker, an extension reload and a browser restart, so the
   * stamp also carries expiry evidence: a session left overnight is already
   * past both windows. This is its hydrated mirror for synchronous recompute:
   * start reads it, changes write through (throttled while playing), and no
   * timer is needed to expire it.
   */
  let listenSession = null;
  let lastListenPersistAt = null;
  const desired = {};
  const lastSent = {};
  const pendingClears = new Set();
  const clearEpisodeSent = new Set();
  for (const source of SOURCES) {
    desired[source] = undefined;
    lastSent[source] = "null";
  }

  let port = null;
  let disconnectHandler = null;
  let sequence = 0;
  let debugSeq = 0;
  const debugRequests = new Map();
  let debugWrites = Promise.resolve();
  let limiter = null;
  let bridgeState = BRIDGE.IDLE;
  let availability = AVAILABILITY.UNKNOWN;
  let reason = null;
  let reasonKind = null;
  let detail = null;
  let chosenTransport = null;
  let helloTransport = DEFAULT_TRANSPORT;
  let helloTimer = null;
  let helloSentAt = 0;
  let helloProgress = false;
  let helloFallbackSent = false;
  let hostSources = {};
  let hungCount = 0;
  let backoffMs = BACKOFF_MIN_MS;
  let reconnectTimer = null;
  let lastPingAt = 0;
  let lastPongAt = 0;
  let lastPersisted = "";
  let lastPersistedAt = null;
  let touchStatusPersist = false;
  let lastTabsJson = "";
  let restorePromise = null;
  const totals = new Map();
  let totalsWriteTimer = null;
  let lastTotalsWriteAt = -Infinity;
  /** Session state is per source; the other source's publishes cannot add plays. */
  const lastRemembered = new Map();
  /** Last published timed sample per source; a changed total mid-play is stale. */
  const lastTimed = new Map();
  let restored = false;
  let hydrated = false;
  let tabsReadable = true;
  let lastIdleStage = null;
  let activeTabId = null;
  const audibleTabs = new Map();

  function helloMessage() {
    const message = { t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: helloTransport };
    if (Object.keys(clientIds).length) message.clientIds = { ...clientIds };
    return message;
  }

  function transportMatchesHello(transport) {
    return helloTransport === "arrpc" ? transport === "arrpc" : transport === "discord-ipc";
  }

  function clearHelloTimer() {
    if (helloTimer !== null) { cancel(helloTimer); helloTimer = null; }
  }

  function armHelloTimer(owner) {
    clearHelloTimer();
    if (helloTransport !== DEFAULT_TRANSPORT) return;
    const handle = schedule(() => { helloTimer = null; retryHelloArRpc(owner, true); }, HELLO_FALLBACK_MS);
    if (handle && typeof handle.unref === "function") handle.unref();
    helloTimer = handle ?? null;
  }

  function postHello(owner = port) {
    helloSentAt = now();
    helloProgress = false;
    if (helloTransport === DEFAULT_TRANSPORT) helloFallbackSent = false;
    const ok = post(helloMessage());
    if (ok) armHelloTimer(owner);
    return ok;
  }

  function retryHelloArRpc(owner = port, force = false) {
    if (!port || port !== owner) return;
    if (bridgeState === BRIDGE.CONNECTED) return;
    if (helloTransport !== DEFAULT_TRANSPORT) return;
    if (helloFallbackSent || helloProgress || !helloSentAt) return;
    if (!force && now() - helloSentAt < HELLO_FALLBACK_MS) return;
    helloFallbackSent = true;
    helloTransport = "arrpc";
    helloSentAt = now();
    clearHelloTimer();
    post(helloMessage());
    persist();
  }

  function status() {
    const activities = {};
    for (const source of SOURCES) activities[source] = desired[source] ?? null;
    return {
      bridgeState,
      availability,
      reason,
      reasonKind,
      detail,
      transportPreference: helloTransport,
      transport: chosenTransport,
      activities,
      hostSources,
      enabled: { ...enabled },
      sources: { ...enabled },
      updatedAt: now(),
    };
  }

  function persist() {
    const payload = status();
    const { updatedAt: _drop, ...stable } = payload;
    const key = JSON.stringify(stable);
    const age = lastPersistedAt === null ? Infinity : payload.updatedAt - lastPersistedAt;
    const touch = touchStatusPersist || age > STATUS_TOUCH_MS;
    if (key === lastPersisted && !touch) return;
    if (key === lastPersisted && payload.updatedAt === lastPersistedAt) return;
    lastPersisted = key;
    lastPersistedAt = payload.updatedAt;
    const writes = [];
    try {
      if (api.storage?.session) writes.push(api.storage.session.set({ [STATUS_KEY]: payload }));
      if (api.storage?.local) writes.push(api.storage.local.set({ [STATUS_KEY]: payload }));
    } catch (_) {}
    for (const write of writes) if (write && typeof write.catch === "function") write.catch(() => {});
  }

  function finiteStamp(value) {
    if (value === null || value === undefined || value === "") return undefined;
    const stamp = Number(value);
    return Number.isFinite(stamp) ? stamp : undefined;
  }

  function appendDebug(entry) {
    if (!debugTiming || !api.storage?.local) return;
    if (!entry || typeof entry !== "object" || !Number.isFinite(Number(entry.ts))) return;
    debugWrites = debugWrites.then(async () => {
      if (!debugTiming) return;
      let stored = null;
      try { stored = await api.storage.local.get(DEBUG_LOG_KEY); } catch { return; }
      const raw = stored ? stored[DEBUG_LOG_KEY] : null;
      const lines = Array.isArray(raw) ? raw.slice(-(DEBUG_LOG_MAX - 1)) : [];
      lines.push(entry);
      try { await api.storage.local.set({ [DEBUG_LOG_KEY]: lines }); } catch {}
    }).catch(() => {});
  }

  function receiveDebug(message) {
    if (!debugTiming || !message || typeof message !== "object") return;
    const entry = { ts: now(), hop: "background.receive", cmd: message.t };
    const stamp = finiteStamp(message.state ? message.state.at : undefined);
    if (stamp !== undefined) entry.sentAt = stamp;
    appendDebug(entry);
  }

  function requestDebugLog(message, sendResponse) {
    const reply = (value) => { if (typeof sendResponse === "function") sendResponse(value); };
    if (!port) { reply({ ok: false, error: "Native host unavailable" }); return true; }
    const id = "debug:" + (++debugSeq);
    const limit = Number.isInteger(message.limit)
      ? Math.min(DEBUG_LOG_VIEW, Math.max(1, message.limit))
      : DEBUG_LOG_VIEW;
    const timer = schedule(() => {
      const pending = debugRequests.get(id);
      if (!pending) return;
      debugRequests.delete(id);
      pending.reply({ ok: false, error: "Native host did not answer" });
    }, 2000);
    debugRequests.set(id, { reply, timer });
    if (!post({ t: "debug-log", id, limit })) {
      const pending = debugRequests.get(id);
      debugRequests.delete(id);
      if (pending) {
        cancel(pending.timer);
        pending.reply({ ok: false, error: "Native host unavailable" });
      }
    }
    return true;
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
    for (const source of SOURCES) {
      const bucket = {};
      for (const [tabId, entry] of tabs.get(source)) {
        if (source === SOURCE_CRUNCHY) {
          bucket[tabId] = { entry, at: entry.updatedAt || 0 };
        } else {
          bucket[tabId] = { state: entry.state, at: entry.at, rankAt: entry.rankAt };
        }
      }
      out[source] = bucket;
    }
    return out;
  }

  function persistTabs() {
    if (!restored || !tabsReadable || !api.storage?.session) return;
    const snapshot = snapshotTabs();
    const json = JSON.stringify(snapshot);
    if (json === lastTabsJson) return;
    lastTabsJson = json;
    try {
      const write = api.storage.session.set({ [TABS_KEY]: snapshot });
      if (write && typeof write.catch === "function") write.catch(() => {});
    } catch (_) {}
  }

  function hydrateTabs(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const restoredAt = now();
    let restoredAny = false;
    for (const source of SOURCES) {
      const bucket = raw[source];
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
      for (const [key, entry] of Object.entries(bucket)) {
        const tabId = Number(key);
        if (!Number.isInteger(tabId) || tabId < 0 || !entry || typeof entry !== "object") continue;
        const at = Number(entry.at);
        if (!Number.isFinite(at) || at <= 0) continue;
        if (source === SOURCE_CRUNCHY) {
          if (!entry.entry || typeof entry.entry !== "object") continue;
          entry.entry.restored = true;
          entry.entry.restoredAt = restoredAt;
          tabs.get(source).set(tabId, entry.entry);
        } else {
          if (!entry.state || typeof entry.state !== "object") continue;
          const rankAt = Number(entry.rankAt);
          tabs.get(source).set(tabId, {
            state: entry.state,
            at,
            rankAt: Number.isFinite(rankAt) ? rankAt : at,
            restored: true,
            restoredAt,
          });
        }
        restoredAny = true;
      }
    }
    return restoredAny;
  }

  function restore() {
    if (restorePromise) return restorePromise;
    restorePromise = (async () => {
      try {
        if (!api.storage?.session) return false;
        const stored = await api.storage.session.get(TABS_KEY);
        return hydrateTabs(stored ? stored[TABS_KEY] : null);
      } catch (_) {
        tabsReadable = false;
        return false;
      } finally {
        restored = true;
      }
    })();
    return restorePromise;
  }

  // Dedupe is per-connection: a fresh port starts with nothing sent, so the
  // watchdog re-emits the current card instead of trusting a dead port's log.
  function resetLastSent() {
    for (const source of SOURCES) lastSent[source] = undefined;
  }

  function dropPort() {
    if (!port) return;
    const dying = port;
    port = null;
    const handler = disconnectHandler;
    disconnectHandler = null;
    chosenTransport = null;
    clearEpisodeSent.clear();
    resetLastSent();
    helloTransport = DEFAULT_TRANSPORT;
    helloSentAt = 0;
    helloProgress = false;
    helloFallbackSent = false;
    hostSources = {};
    clearHelloTimer();
    try { dying.onMessage.removeListener(onNativeMessage); } catch (_) {}
    try { dying.onDisconnect.removeListener(handler); } catch (_) {}
    try { dying.disconnect(); } catch (_) {}
    for (const [id, pending] of debugRequests) {
      cancel(pending.timer);
      pending.reply({ ok: false, error: "Native host unavailable" });
      debugRequests.delete(id);
    }
  }

  function post(message) {
    if (!port) return false;
    try {
      port.postMessage(message);
      return true;
    } catch (error) {
      const text = String((error && error.message) || error);
      detail = text;
      dropPort();
      const verdict = applyFailure(text);
      const nextState = verdict.bridgeState === BRIDGE.CONNECTED ? BRIDGE.WAITING : verdict.bridgeState;
      setBridge(nextState, text, {
        availability: verdict.availability,
        reason: verdict.reason,
        reasonKind: verdict.kind,
      });
      scheduleReconnect();
      return false;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null || !SOURCES.some((source) => enabled[source])) return;
    const delay = backoffMs;
    backoffMs = Math.min(BACKOFF_MAX_MS, Math.round(backoffMs * 1.6));
    reconnectTimer = schedule(() => {
      reconnectTimer = null;
      ensurePort();
    }, delay);
  }

  function onNativeMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.t === "debug-log") {
      const pending = debugRequests.get(message.id);
      if (!pending) return;
      debugRequests.delete(message.id);
      cancel(pending.timer);
      if (message.ok) {
        pending.reply({ ok: true, lines: Array.isArray(message.lines) ? message.lines : [] });
      } else {
        const error = typeof message.error === "string" && message.error ? message.error : "Host log unavailable";
        pending.reply({ ok: false, error });
      }
      return;
    }
    if (message.t === "status") {
      if (helloTransport === "arrpc" && message.transport === "discord-ipc") return;
      if (message.sources && typeof message.sources === "object") hostSources = message.sources;
      const next = bridgeStatusOf(
        { bridgeState, lastError: detail, availability, reason, reasonKind, transport: chosenTransport },
        message,
        hungCount
      );
      if (next.bridgeState === BRIDGE.CONNECTED) {
        helloProgress = true;
        if (transportMatchesHello(message.transport)) chosenTransport = next.transport;
        clearHelloTimer();
        backoffMs = BACKOFF_MIN_MS;
        hungCount = 0;
        setBridge(BRIDGE.CONNECTED, null, { availability: AVAILABILITY.AVAILABLE, reason: null, reasonKind: null });
        // The worker may have slept past the stop window; a replay must use
        // the clock now, not a timer built before the reconnect. Before boot
        // hydration there is no trustworthy card to recompute yet.
        if (hydrated) {
          recompute();
          push(true);
        }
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
        helloProgress = true;
        clearHelloTimer();
        if (transportMatchesHello(message.transport)) chosenTransport = message.transport;
        backoffMs = BACKOFF_MIN_MS;
        hungCount = 0;
        if (bridgeState !== BRIDGE.CONNECTED) {
          setBridge(BRIDGE.CONNECTED, null, { availability: AVAILABILITY.AVAILABLE, reason: null, reasonKind: null });
        }
      } else {
        const text = typeof message.error === "string" && message.error ? message.error : "activity not delivered";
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
      lastPongAt = now();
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
    if (!SOURCES.some((source) => enabled[source])) {
      setBridge(BRIDGE.IDLE, null, { availability: AVAILABILITY.UNKNOWN, reason: null, reasonKind: null });
      return;
    }
    try {
      port = api.runtime.connectNative(HOST_NAME);
    } catch (error) {
      applyFailure(String((error && error.message) || error));
      scheduleReconnect();
      return;
    }
    clearEpisodeSent.clear();
    resetLastSent();
    port.onMessage.addListener(onNativeMessage);
    disconnectHandler = () => onPortDisconnect(port);
    port.onDisconnect.addListener(disconnectHandler);
    helloTransport = DEFAULT_TRANSPORT;
    setBridge(BRIDGE.CONNECTING, null, { availability: AVAILABILITY.UNKNOWN, reason: null, reasonKind: null });
    postHello(port);
  }

  function queuedPayloadsFor(source) {
    return limiter?.queuedFor ? limiter.queuedFor(source) : [];
  }

  function hasQueuedFor(source) {
    return queuedPayloadsFor(source).length > 0;
  }

  function hasQueuedJson(source, json) {
    return queuedPayloadsFor(source).some(
      (payload) => payload && typeof payload === "object" && JSON.stringify(payload.activity ?? null) === json
    );
  }

  function push(force = false) {
    if (!port || !SENDABLE.has(bridgeState)) return;
    if (!limiter) {
      limiter = createCoalescingLimiter({
        send: (payload) => {
          const id = payload.source + ":" + (++sequence);
          const sentAt = now();
          const ok = post({ t: "activity", source: payload.source, id, activity: payload.activity, sentAt, debug: debugTiming });
          if (ok) {
            lastSent[payload.source] = JSON.stringify(payload.activity ?? null);
            if (payload.activity === null) clearEpisodeSent.add(payload.source);
            else clearEpisodeSent.delete(payload.source);
          }
          if (ok && debugTiming) appendDebug({ ts: sentAt, hop: "background.hostSend", cmd: "SET_ACTIVITY", nonce: id, sentAt });
        },
        now,
        schedule,
        cancel,
      });
    }
    for (const source of [...pendingClears]) {
      const id = source + ":" + (++sequence);
      const sentAt = now();
      if (!post({ t: "activity", source, id, activity: null, sentAt, debug: debugTiming })) return;
      pendingClears.delete(source);
      lastSent[source] = "null";
      clearEpisodeSent.add(source);
      if (debugTiming) appendDebug({ ts: sentAt, hop: "background.hostSend", cmd: "SET_ACTIVITY", nonce: id, sentAt });
    }
    for (const source of SOURCES) {
      if (!enabled[source]) continue;
      if (desired[source] === undefined) continue;
      const json = JSON.stringify(desired[source]);
      if (hasQueuedJson(source, json)) continue;
      if (json === "null" && clearEpisodeSent.has(source)) continue;
      // Nothing was sent on this connection yet, so a null desired has
      // nothing to clear on a fresh host; a queued card still gets its clear.
      if (!force && json === "null" && lastSent[source] === undefined && !hasQueuedFor(source)) continue;
      if (!force && json === lastSent[source]) continue;
      limiter.push({ source, activity: desired[source] });
      if (json !== "null") clearEpisodeSent.delete(source);
    }
  }

  function isRestoredFresh(entry, at) {
    if (entry?.restored !== true) return true;
    const stamp = Number(entry.restoredAt);
    return Number.isFinite(stamp) && at - stamp < RESTORED_TTL_MS;
  }

  /**
   * A confirmed-audible playing sample is liveness evidence on its own. The
   * YouTube Music content script stays silent on a steady playhead, so a
   * message-age TTL would prune a track that is still playing. Refresh the
   * stamp on each watchdog pass while audio is live; a paused or silent tab
   * still ages out, and the idle window clears its card.
   */
  function isLivePlayingYoutubeEntry(tabId, entry) {
    return entry && audibleTabs.get(tabId) === true && validPlayingSample(entry.state);
  }

  function pruneStale(map, at, source) {
    for (const [tabId, entry] of map) {
      if (source === SOURCE_YOUTUBE_MUSIC && isLivePlayingYoutubeEntry(tabId, entry)) {
        entry.at = at;
        if (entry.restored === true) entry.restoredAt = at;
        continue;
      }
      if (entry && entry.restored === true) {
        if (!isRestoredFresh(entry, at)) map.delete(tabId);
        continue;
      }
      const stamp = entry.at ?? entry.updatedAt ?? 0;
      if (at - stamp > TAB_TTL_MS) map.delete(tabId);
    }
  }

  /** Only card text is cached; art and links always come from the live page. */
  const CACHED_TEXT_FIELDS = ["title", "channel", "album", "views"];
  const YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  function cachedText(value) {
    if (typeof value !== "string") return null;
    const text = value.replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 256) : null;
  }

  function youtubeIdFromUrl(raw) {
    if (typeof raw !== "string" || !raw) return null;
    try {
      const parsed = new URL(raw);
      if (
        parsed.hostname !== "music.youtube.com" && parsed.hostname !== "www.youtube.com" &&
        parsed.hostname !== "youtube.com"
      ) return null;
      const id = parsed.searchParams.get("v");
      return id && YT_VIDEO_ID.test(id) ? id : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * The page URL and the player-bar track link must name the same video. An
   * SPA can leave the URL on the previous song, and a title names nothing, so
   * neither alone may borrow or persist named fields under a new ID.
   */
  function confirmedYoutubeId(state) {
    if (!state || typeof state !== "object") return null;
    const fromUrl =
      typeof state.mediaId === "string" && YT_VIDEO_ID.test(state.mediaId) ? state.mediaId : null;
    const fromBar = youtubeIdFromUrl(state.trackUrl);
    return fromUrl && fromUrl === fromBar ? fromUrl : null;
  }

  function cachedTextKey(source, state) {
    if (source !== SOURCE_YOUTUBE_MUSIC) return null;
    const id = confirmedYoutubeId(state);
    return id ? source + "|" + id : null;
  }

  function persistListenSession(at) {
    if (!api.storage?.local) return;
    try {
      const write = api.storage.local.set({ [LISTEN_SESSION_KEY]: listenSession });
      if (write && typeof write.catch === "function") write.catch(() => {});
      lastListenPersistAt = at;
    } catch (_) {}
  }

  async function loadListenSession() {
    try {
      const stored = await api.storage.local.get(LISTEN_SESSION_KEY);
      listenSession = readListenSession(stored ? stored[LISTEN_SESSION_KEY] : null);
    } catch (_) {
      listenSession = null;
    }
  }

  /**
   * One evaluation of the listening clock. `playing` is a live, valid playing
   * sample or null. Every stage is derived from stored stamps against `at`:
   * a worker waking inside the grace resumes the same anchor, and a worker
   * waking past either window lands directly in that window. No timer runs
   * while the worker is suspended.
   */
  function evaluateListenSession(playing, at) {
    if (playing) {
      const stored = listenSession;
      const paused = stored && stored.pausedAtMs !== null;
      /**
       * A live playing sample is continuity evidence by itself: the content
       * script reports changes, not steady seconds, so a watchdog recompute or
       * a silent 11-30 s gap over a still-playing tab is normal. The grace
       * measures a stop (pausedAtMs) and a sample that is no longer playing;
       * applying it to an active sample is what dropped the clock to 0:00
       * mid-track. A session left behind past the idle window still re-anchors.
       */
      const stoppedAfterGrace = Boolean(stored) && paused && at - stored.pausedAtMs >= LISTEN_GRACE_MS;
      const abandoned = Boolean(stored) && !paused && stored.lastSeenMs !== null &&
        at - stored.lastSeenMs >= IDLE_CLEAR_MS;
      const expired = stoppedAfterGrace || abandoned;
      const restarting = !stored || paused || expired || stored.anchorMs === null;
      listenSession = {
        anchorMs: stored && !expired && stored.anchorMs !== null ? stored.anchorMs : at,
        lastSeenMs: at,
        pausedAtMs: null,
      };
      // A play start (fresh session, resume from pause, or re-anchor after
      // expiry) writes at once; a continuing play only refreshes the stamp on
      // the throttle interval.
      if (restarting || at - lastListenPersistAt >= LISTEN_PERSIST_INTERVAL_MS) {
        persistListenSession(at);
      }
      return "playing";
    }
    const stored = listenSession;
    if (!stored) return "none";
    const idleSince = stored.pausedAtMs !== null ? stored.pausedAtMs : stored.lastSeenMs;
    if (idleSince === null) {
      listenSession = { ...stored, pausedAtMs: at };
      persistListenSession(at);
      return "paused";
    }
    // Keep the first stop stamp: a paused keepalive must not restart the
    // five-minute window. A late wake has no pause sample, so backdate to the
    // stored last-seen stamp and measure from the real stop instead.
    const stopAt = stored.pausedAtMs !== null ? stored.pausedAtMs : idleSince;
    if (at - idleSince >= IDLE_CLEAR_MS || at - idleSince >= LISTEN_GRACE_MS) {
      listenSession = { ...stored, anchorMs: null, pausedAtMs: stopAt };
      persistListenSession(at);
      return at - idleSince >= IDLE_CLEAR_MS ? "clear" : "paused";
    }
    if (stored.pausedAtMs === null) {
      listenSession = { ...stored, pausedAtMs: at };
      persistListenSession(at);
    }
    return "paused";
  }

  /**
   * Minimal mode's stamp is the session's anchor in whole seconds, never a
   * position rebuilt from the current pass. An identity change does not touch
   * it; a sample with no stable identity still gets no invented anchor.
   */
  function minimalStartSeconds(source, state, anchorMs) {
    if (!totalsKey(source, state)) return undefined;
    const at = Number(anchorMs);
    return Number.isFinite(at) && at > 0 ? Math.floor(at / 1000) : undefined;
  }

  /**
   * YouTube Music only. Crunchyroll reads its own crunchy keys in
   * crunchyActivity, so a YouTube Music setting cannot reach that card.
   */
  function youtubeDisplayOptions(state, anchorMs) {
    const start = settings.clock === CLOCK_MINIMAL
      ? minimalStartSeconds(SOURCE_YOUTUBE_MUSIC, state, anchorMs)
      : undefined;
    return { ...settings, start };
  }

  /** A cache key needs a source and a stable identity; no identity, no borrow. */
  function totalsKey(source, state) {
    if (!state || typeof state !== "object") return null;
    let identity = null;
    if (source === SOURCE_YOUTUBE_MUSIC) {
      identity = state.mediaId || state.trackUrl;
    } else if (source === SOURCE_CRUNCHY) {
      const composite = state.seriesUrl &&
        state.seasonNumber !== null && state.seasonNumber !== undefined &&
        state.episodeNumber !== null && state.episodeNumber !== undefined
        ? `${state.seriesUrl}|${state.seasonNumber}|${state.episodeNumber}`
        : null;
      identity = state.episodeUrl || composite;
    }
    if (typeof identity !== "string" && typeof identity !== "number") return null;
    const text = String(identity).trim();
    return text ? source + "|" + text : null;
  }

  /** Decayed play count; a missing count is one play, never NaN. */
  function totalScore(entry, at) {
    const plays = Number.isFinite(entry.plays) && entry.plays > 0 ? entry.plays : 1;
    const stamp = Number(entry.at);
    const ageDays = Number.isFinite(stamp)
      ? Math.max(0, (at - stamp) / (24 * 60 * 60 * 1000))
      : 0;
    return plays * Math.pow(0.5, ageDays / TOTALS_HALF_LIFE_DAYS);
  }

  /** Evict the lowest score first; an older `at` breaks ties. */
  function capTotals() {
    if (totals.size <= TOTALS_MAX_ENTRIES) return;
    const at = now();
    const lowestFirst = [...totals.entries()].sort((a, b) => {
      const delta = totalScore(a[1], at) - totalScore(b[1], at);
      return delta !== 0 ? delta : a[1].at - b[1].at;
    });
    for (const [key] of lowestFirst.slice(0, totals.size - TOTALS_MAX_ENTRIES)) totals.delete(key);
  }

  /** Corrupt or absent storage starts empty, the same way loadConfig does. */
  async function loadTotals() {
    let stored = null;
    try {
      stored = await api.storage.local.get([TOTALS_KEY]);
    } catch (_) {
      stored = null;
    }
    const raw = stored && stored[TOTALS_KEY];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        if (typeof key !== "string" || !key || !value || typeof value !== "object") continue;
        const total = Number(value.total);
        const stamp = Number(value.at);
        if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(stamp) || stamp <= 0) continue;
        const plays = Number(value.plays);
        const record = {
          total,
          at: stamp,
          plays: Number.isFinite(plays) && plays > 0 ? plays : 1,
        };
        // Duration-only records stay valid; only card text is ever read back,
        // so a legacy art/link field cannot survive a reload.
        if (key.startsWith(SOURCE_YOUTUBE_MUSIC + "|")) {
          for (const field of CACHED_TEXT_FIELDS) {
            const text = cachedText(value[field]);
            if (text) record[field] = text;
          }
        }
        totals.set(key, record);
      }
    }
    capTotals();
  }

  /** One write at a time; the flushed snapshot is always the current map. */
  function flushTotals() {
    if (totalsWriteTimer !== null) {
      cancel(totalsWriteTimer);
      totalsWriteTimer = null;
    }
    if (!api.storage?.local) return;
    lastTotalsWriteAt = now();
    capTotals();
    const snapshot = {};
    for (const [key, value] of totals) snapshot[key] = value;
    try {
      const write = api.storage.local.set({ [TOTALS_KEY]: snapshot });
      if (write && typeof write.catch === "function") write.catch(() => {});
    } catch (_) {}
  }

  function scheduleTotalsWrite() {
    if (!api.storage?.local || totalsWriteTimer !== null) return;
    const wait = Math.max(0, TOTALS_WRITE_INTERVAL_MS - (now() - lastTotalsWriteAt));
    totalsWriteTimer = schedule(flushTotals, wait);
  }

  function rememberTotal(source, state, total) {
    const value = Number(total);
    if (!Number.isFinite(value) || value <= 0) return;
    const key = totalsKey(source, state);
    if (!key) return;
    const at = now();
    const previous = totals.get(key);
    const last = lastRemembered.get(source);
    const session = !last || last.key !== key || at - last.at > TOTALS_SESSION_GAP_MS;
    const plays = previous ? (session ? previous.plays + 1 : previous.plays) : 1;
    const totalChanged = !previous || Math.abs(previous.total - value) > 0.5;
    const playsChanged = !previous || plays !== previous.plays;
    const record = { total: value, at, plays };
    // Only live text for the exact confirmed ID is written; a cache-filled
    // sample cannot launder the previous song's fields under a new identity.
    if (cachedTextKey(source, state) === key) {
      for (const field of CACHED_TEXT_FIELDS) {
        const live = cachedText(state[field]);
        const old = previous ? cachedText(previous[field]) : null;
        if (live) record[field] = live;
        else if (old) record[field] = old;
      }
    }
    totals.set(key, record);
    lastRemembered.set(source, { key, at });
    capTotals();
    // A new total, or a new play, must survive suspension; a timestamp refresh can wait.
    if (totalChanged || playsChanged) flushTotals();
    else scheduleTotalsWrite();
  }

  /**
   * A changed live total for an identity we already remember is trusted only
   * with ownership evidence. The worker has no media-element source, so a
   * near-zero playhead counts only on a coherent identity with no timed sample
   * yet in this play - a cold start or a genuinely new source. A read taken
   * mid-play fails closed: its total belongs to an outgoing element. A
   * different key has no remembered total and is always accepted. Mirrors the
   * content script's ownsFreshTiming / playheadInside / pendingTiming gates.
   */
  function ownsLiveTotal(source, state, key, cachedTotal, live) {
    if (!(Number.isFinite(live) && live > 0)) return true;
    if (!(Number.isFinite(cachedTotal) && cachedTotal > 0)) return true;
    if (Math.abs(cachedTotal - live) <= 0.5) return true;
    const raw = state.position;
    const position = Number(raw);
    const measured = raw !== null && raw !== undefined && raw !== "" && Number.isFinite(position);
    if (
      source === SOURCE_YOUTUBE_MUSIC &&
      measured && cachedTotal < MIN_HANDOVER_TOTAL_SECONDS &&
      position > cachedTotal + 0.5 && live >= position &&
      Boolean(confirmedYoutubeId(state))
    ) return true;
    if (lastTimed.get(source) === key) return false;
    const coherent = source === SOURCE_YOUTUBE_MUSIC
      ? Boolean(confirmedYoutubeId(state))
      : Boolean(key);
    if (!coherent) return false;
    return measured && position >= 0 && position <= FRESH_POSITION_SECONDS;
  }

  /**
   * Decide the outgoing card's total before the builder stamps it. Without
   * ownership evidence the remembered total drives the card and the cache is
   * left untouched; cached text still fills warm cards exactly as before.
   */
  function withGuardedTotals(source, state) {
    if (!state || state.paused !== false) return { state, trusted: true };
    const key = totalsKey(source, state);
    const cached = key ? totals.get(key) : null;
    if (!cached) return { state: withCachedMetadata(source, state), trusted: true };
    const live = Number(state.duration);
    const trusted = ownsLiveTotal(source, state, key, Number(cached.total), live);
    const effective = trusted ? state : { ...state, duration: Number(cached.total) };
    return { state: withCachedMetadata(source, effective), trusted };
  }

  /** Remember the key we just published so a later changed total reads as stale. */
  function markTimed(source, state) {
    lastTimed.set(source, totalsKey(source, state));
  }

  /**
   * A remembered total fills only a missing total; text fills only fields the
   * live read left empty. An owned live value wins, art and links are never
   * borrowed, and no position is ever invented.
   */
  function withCachedMetadata(source, state) {
    if (!state || state.paused !== false) return state;
    const key = totalsKey(source, state);
    const cached = key ? totals.get(key) : null;
    if (!cached) return state;
    const out = { ...state };
    const live = Number(out.duration);
    if (!(Number.isFinite(live) && live > 0) && Number(cached.total) > 0) {
      out.duration = Number(cached.total);
    }
    if (cachedTextKey(source, state) === key) {
      for (const field of CACHED_TEXT_FIELDS) {
        if (!cachedText(out[field])) {
          const text = cachedText(cached[field]);
          if (text) out[field] = text;
        }
      }
    }
    return out;
  }

  function youtubeActivity(entry, at, listenAnchorMs, keepSessionClock = false, noTimestamps = false) {
    const { state, trusted } = withGuardedTotals(SOURCE_YOUTUBE_MUSIC, entry.state);
    const bias = rateBiasMs(state);
    const sampled = sampleAt(entry, entry.at);
    const anchor = sampled + bias;
    const options = youtubeDisplayOptions(state, listenAnchorMs);
    // Minimal mode's timer belongs to the session, not this pass, so a short
    // pause keeps showing it. Only the builder's timestamp gate sees a playing
    // sample; cache ownership still reads the real paused one.
    const wireState = keepSessionClock ? { ...state, paused: false } : state;
    const activity = buildYoutube(bias ? { ...wireState, at: anchor } : wireState, anchor, options);
    if (noTimestamps && activity?.timestamps) delete activity.timestamps;
    if (activity?.timestamps && !noTimestamps && state.paused === false) {
      markTimed(SOURCE_YOUTUBE_MUSIC, state);
      if (trusted) rememberTotal(SOURCE_YOUTUBE_MUSIC, state, state.duration);
    }
    return activity;
  }

  /**
   * Crunchy-only display options: the crunchy keys never reuse the YouTube
   * Music keys, so a YouTube Music choice cannot thin this card.
   */
  function crunchyActivity(state, at, noTimestamps = false) {
    const { state: effective, trusted } = withGuardedTotals(SOURCE_CRUNCHY, state);
    const activity = buildCrunchy(effective, at, {
      watchButton: settings.crunchyWatchButton,
      seriesButton: settings.crunchySeriesButton,
      timestamps: settings.crunchyTimestamps,
    });
    if (noTimestamps && activity?.timestamps) delete activity.timestamps;
    if (activity?.timestamps && effective.paused === false) {
      markTimed(SOURCE_CRUNCHY, effective);
      if (trusted) rememberTotal(SOURCE_CRUNCHY, effective, effective.duration);
    }
    return activity;
  }

  /**
   * A sample can drive the listening clock only when it is playing, with a
   * measured position and a positive duration. The builders enforce the same
   * gate before any stamp goes on the wire.
   */
  function validPlayingSample(state) {
    if (!state || state.paused !== false) return false;
    const duration = Number(state.duration);
    if (!Number.isFinite(duration) || duration <= 0) return false;
    const raw = state.position;
    const position = raw === null || raw === undefined || raw === "" ? Number.NaN : Number(raw);
    return Number.isFinite(position);
  }

  function tabAudible(tabId) {
    return audibleTabs.get(tabId) !== false;
  }

  function youtubeStamp(entry) {
    return Math.max(entry?.at ?? 0, entry?.rankAt ?? 0);
  }

  function resolutionRank(entry, activeTabId) {
    return [
      entry.stale === true ? 1 : 0,
      entry.restored === true ? 1 : 0,
      entry.paused === false ? 0 : 1,
      activeTabId !== null && entry.tabId === activeTabId ? 0 : 1,
      -(entry.stamp ?? 0),
      entry.tabId ?? 0,
    ];
  }

  function compareResolutionEntries(a, b, activeTabId) {
    const left = resolutionRank(a, activeTabId);
    const right = resolutionRank(b, activeTabId);
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    return 0;
  }

  function pickResolutionEntry(entries, at, activeTabId) {
    const usable = entries.filter((entry) => entry && isRestoredFresh(entry, at));
    if (!usable.length) return null;
    usable.sort((a, b) => compareResolutionEntries(a, b, activeTabId));
    return usable[0];
  }

  function pickWinner(candidates) {
    const ranked = candidates.filter((candidate) => candidate.card);
    if (!ranked.length) return null;
    ranked.sort((a, b) =>
      compareResolutionEntries(a, b, activeTabId) || (a.order - b.order));
    return ranked[0].source;
  }

  function recompute() {
    const at = now();
    for (const source of SOURCES) if (!enabled[source]) tabs.get(source).clear();
    pruneStale(tabs.get(SOURCE_YOUTUBE_MUSIC), at, SOURCE_YOUTUBE_MUSIC);
    pruneStale(tabs.get(SOURCE_CRUNCHY), at, SOURCE_CRUNCHY);
    persistTabs();

    // Minimal mode keeps the last known YouTube Music track as a paused look
    // (no timestamps) until the idle window clears it. Crunchyroll
    // publishes only while playing, under its own display keys.
    const keepPaused = settings.clock === CLOCK_MINIMAL;
    // A warm card is eligible only when the exact current ID can fill its
    // title; an arbitrary title or a stale page ID never promotes a tab.
    const youtubeEntries = [];
    for (const [tabId, entry] of tabs.get(SOURCE_YOUTUBE_MUSIC)) {
      if (!entry.state || !isRestoredFresh(entry, at)) continue;
      const state = withCachedMetadata(SOURCE_YOUTUBE_MUSIC, entry.state);
      if (!keepPaused && state.paused !== false) continue;
      if (!clampYoutube(state.title)) continue;
      youtubeEntries.push({
        ...entry, tabId, state,
        restored: entry.restored === true,
        paused: state.paused,
        stamp: youtubeStamp(entry),
        stale: at - Math.max(entry.at ?? 0, entry.rankAt ?? 0) > WINNER_FRESH_MS,
      });
    }
    const bestYoutube = pickResolutionEntry(youtubeEntries, at, activeTabId);

    const crunchyEntries = [];
    for (const [tabId, entry] of tabs.get(SOURCE_CRUNCHY)) {
      if (!isRestoredFresh(entry, at)) continue;
      const resolved = resolveTab(entry, at);
      if (!resolved || !isEligible(resolved)) continue;
      crunchyEntries.push({
        ...resolved, tabId: resolved.tabId ?? tabId,
        restored: entry.restored === true,
        restoredAt: entry.restoredAt,
        paused: resolved.paused,
        stamp: resolved.rankAt ?? resolved.updatedAt ?? 0,
        stale: at - (resolved.rankAt ?? resolved.updatedAt ?? 0) > WINNER_FRESH_MS,
      });
    }
    const bestCrunchy = pickResolutionEntry(crunchyEntries, at, activeTabId);
    const crunchyPresence = bestCrunchy;
    const crunchyUsable = Boolean(crunchyPresence) && !crunchyPresence.adBreak &&
      crunchyPresence.paused === false;

    const youtubePlaying = bestYoutube && validPlayingSample(bestYoutube.state) &&
      (!bestYoutube.restored || audibleTabs.get(bestYoutube.tabId) === true)
      ? bestYoutube.state
      : null;
    const playing = youtubePlaying ||
      (crunchyUsable && validPlayingSample(crunchyPresence) ? crunchyPresence : null);
    const stage = evaluateListenSession(playing, at);
    const firstClear = stage === "clear" && lastIdleStage !== "clear";
    lastIdleStage = stage;
    const anchorMs = listenSession ? listenSession.anchorMs : null;
    // A live session anchor keeps the uptime clock on the card even when the
    // last sample is paused, until the 30 s stop window expires.
    const keepSessionClock = settings.clock === CLOCK_MINIMAL && anchorMs !== null;

    const youtubeCard = stage === "clear" || !bestYoutube ? null
      : youtubeActivity(bestYoutube, at, anchorMs, keepSessionClock, Boolean(bestYoutube.restored));
    const crunchyCard = stage === "clear" || !crunchyUsable ? null
      : crunchyActivity(crunchyPresence, at, Boolean(bestCrunchy.restored));
    /**
     * A silent source cannot keep an expired pair on the wire: the host
     * refuses to replay it and the last frame freezes at its end. Dropping the
     * card leaves the other source free to win and clears this one, and the
     * next real sample republishes at once.
     */
    const youtubeLive = isExpiredCard(youtubeCard, at) ? null : youtubeCard;
    const crunchyLive = isExpiredCard(crunchyCard, at) ? null : crunchyCard;

    const winner = pickWinner([
      {
        source: SOURCE_YOUTUBE_MUSIC,
        card: youtubeLive,
        tabId: bestYoutube?.tabId,
        paused: !bestYoutube || bestYoutube.state.paused !== false || !tabAudible(bestYoutube.tabId),
        stamp: bestYoutube ? youtubeStamp(bestYoutube) : 0,
        order: 0,
        restored: Boolean(bestYoutube?.restored),
        stale: bestYoutube ? bestYoutube.stale : true,
      },
      {
        source: SOURCE_CRUNCHY,
        card: crunchyLive,
        tabId: bestCrunchy?.tabId,
        paused: !crunchyPresence || crunchyPresence.paused !== false || !tabAudible(bestCrunchy.tabId),
        stamp: bestCrunchy ? bestCrunchy.rankAt ?? bestCrunchy.updatedAt ?? 0 : 0,
        order: 1,
        restored: Boolean(bestCrunchy?.restored),
        stale: bestCrunchy ? bestCrunchy.stale : true,
      },
    ]);

    desired[SOURCE_YOUTUBE_MUSIC] = enabled[SOURCE_YOUTUBE_MUSIC] && winner === SOURCE_YOUTUBE_MUSIC ? youtubeLive : null;
    desired[SOURCE_CRUNCHY] = enabled[SOURCE_CRUNCHY] && winner === SOURCE_CRUNCHY ? crunchyLive : null;

    persist();
    push(firstClear);
  }

  function handleYoutubeState(message, sender) {
    if (!api) return;
    const tab = sender && sender.tab;
    if (!tab || tab.id === undefined) return;
    if (sender.id !== api.runtime.id) return;
    if (sender.frameId !== undefined && sender.frameId !== 0) return;
    const state = message.state;
    if (!state || typeof state !== "object") return;
    const url = typeof state.pageUrl === "string" && state.pageUrl ? state.pageUrl : tab.url;
    if (sourceForUrl(url) !== SOURCE_YOUTUBE_MUSIC) return;
    if (!enabled[SOURCE_YOUTUBE_MUSIC]) return;
    const at = now();
    const previous = tabs.get(SOURCE_YOUTUBE_MUSIC).get(tab.id);
    const incomingAt = typeof state.at === "number" && Number.isFinite(state.at) ? state.at : null;
    const storedAt = previous && previous.state &&
      typeof previous.state.at === "number" && Number.isFinite(previous.state.at)
      ? previous.state.at
      : null;
    const storedReceipt = previous ? (previous.at ?? previous.rankAt ?? 0) : 0;
    const clockMovedBackward = at < storedReceipt;
    if (incomingAt !== null && storedAt !== null && incomingAt < storedAt &&
        !clockMovedBackward && !(storedAt < at - SAMPLE_SKEW_MS)) return;
    tabs.get(SOURCE_YOUTUBE_MUSIC).set(tab.id, { state, at, rankAt: at });
    if (hydrated) recompute();
  }

  function handleCrunchyState(message, sender) {
    if (!api) return;
    const tab = sender && sender.tab;
    if (!tab || tab.id === undefined) return;
    if (sender.id !== api.runtime.id) return;
    const state = message.state;
    if (!state || typeof state !== "object") return;
    const tabUrl = tab.url || "";
    if (sourceForUrl(tabUrl) !== SOURCE_CRUNCHY) return;
    if (!enabled[SOURCE_CRUNCHY]) return;
    const at = now();
    const carriesData = state.hasVideo === true || [
      "series", "episodeTitle", "seasonNumber", "episodeNumber", "artworkUrl",
      "seriesUrl", "episodeUrl", "synopsis",
    ].some((field) => state[field] !== null && state[field] !== undefined);
    if (!carriesData) return;

    const bucket = tabs.get(SOURCE_CRUNCHY);
    let entry = bucket.get(tab.id);
    const previousEntry = entry;
    const incomingAt = typeof state.at === "number" && Number.isFinite(state.at) ? state.at : null;
    const storedAt = previousEntry && typeof previousEntry.stateAt === "number"
      ? previousEntry.stateAt
      : null;
    const storedReceipt = previousEntry ? (previousEntry.rankAt ?? previousEntry.updatedAt ?? 0) : 0;
    const clockMovedBackward = at < storedReceipt;
    if (incomingAt !== null && storedAt !== null && incomingAt < storedAt &&
        !clockMovedBackward && !(storedAt < at - SAMPLE_SKEW_MS)) return;
    if (!entry) {
      entry = { tabId: tab.id, top: null, frames: {}, pageUrl: tabUrl, updatedAt: 0, rankAt: 0 };
      bucket.set(tab.id, entry);
    }
    if (tabUrl) entry.pageUrl = tabUrl;
    const frameId = sender && Number.isFinite(sender.frameId) ? sender.frameId : 0;
    const trusted = frameId === 0 || isTrustedFrameUrl(sender.url, tabUrl);
    entry = mergeFrame(entry, {
      frameId,
      series: trusted ? state.series ?? null : null,
      episodeTitle: trusted ? state.episodeTitle ?? null : null,
      seasonNumber: trusted ? state.seasonNumber ?? null : null,
      episodeNumber: trusted ? state.episodeNumber ?? null : null,
      artworkUrl: trusted ? state.artworkUrl ?? null : null,
      seriesUrl: trusted ? state.seriesUrl ?? null : null,
      episodeUrl: trusted ? state.episodeUrl ?? null : null,
      synopsis: trusted ? state.synopsis ?? null : null,
      duration: state.duration ?? null,
      position: state.position ?? null,
      paused: state.paused ?? null,
      playbackRate: state.playbackRate ?? null,
      hasVideo: state.hasVideo === true,
      visible: state.visible !== false,
      signals: Array.isArray(state.signals) ? state.signals : [],
      keepalive: state.keepalive === true,
      receivedAt: now(),
    });
    if (state.keepalive !== true) {
      const pos = state.position;
      const finitePos = pos !== null && pos !== undefined && pos !== "" && Number.isFinite(Number(pos));
      if (finitePos) entry.restored = false;
    }
    if (incomingAt !== null) entry.stateAt = incomingAt;
    else if (previousEntry && typeof previousEntry.stateAt === "number") entry.stateAt = previousEntry.stateAt;
    if (hydrated) recompute();
  }

  function handleState(message, sender) {
    if (message.source === SOURCE_YOUTUBE_MUSIC) return handleYoutubeState(message, sender);
    if (message.source === SOURCE_CRUNCHY) return handleCrunchyState(message, sender);
  }

  function handleGone(message, sender) {
    if (!api) return;
    const tab = sender && sender.tab;
    if (!tab || tab.id === undefined) return;
    const source = message.source;
    if (source === SOURCE_YOUTUBE_MUSIC) {
      if (tabs.get(source).delete(tab.id) && hydrated) recompute();
      return;
    }
    if (source === SOURCE_CRUNCHY) {
      const bucket = tabs.get(source);
      const entry = bucket.get(tab.id);
      if (!entry) return;
      const frameId = sender && Number.isFinite(sender.frameId) ? sender.frameId : 0;
      const scope = typeof message.scope === "string" ? message.scope : "frame";
      if (applyGoneToEntry(entry, frameId, scope, now()) === "delete") bucket.delete(tab.id);
      if (hydrated) recompute();
    }
  }

  function handleTabRemoved(tabId) {
    audibleTabs.delete(tabId);
    if (activeTabId === tabId) activeTabId = null;
    let changed = false;
    for (const source of SOURCES) if (tabs.get(source).delete(tabId)) changed = true;
    if (changed && hydrated) recompute();
  }

  function handleTabActivated(tabId) {
    if (!Number.isInteger(tabId) || tabId === activeTabId) return;
    activeTabId = tabId;
    if (hydrated) recompute();
  }

  function handleTabUpdated(tabId, changeInfo) {
    if (!changeInfo || typeof changeInfo !== "object" || !("audible" in changeInfo)) return;
    const tracked = SOURCES.some((source) => tabs.get(source).has(tabId));
    if (!tracked) return;
    const next = changeInfo.audible === true;
    if (audibleTabs.get(tabId) === next) return;
    audibleTabs.set(tabId, next);
    if (hydrated) recompute();
  }

  function handleAlarm(alarm) {
    if (!alarm || alarm.name !== ALARM_NAME) return;
    if (!restored) { void restore().then(() => handleAlarm(alarm)); return; }
    touchStatusPersist = true;
    try {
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
    retryHelloArRpc(port, false);
    // A watchdog wake during boot can land before loadListenSession has read
    // the stored anchor. Recomputing against a null in-memory session would
    // re-anchor a still-playing tab and overwrite the anchor before hydration.
    // The final recompute in start() covers this wake once hydration is done.
    if (hydrated) recompute();
    } finally {
      touchStatusPersist = false;
    }
  }

  function setEnabled(source, next) {
    if (enabled[source] === next) return;
    enabled[source] = next;
    if (!next) {
      const hadCard = (lastSent[source] !== "null" && lastSent[source] !== undefined) || hasQueuedFor(source) ||
        (desired[source] !== null && desired[source] !== undefined);
      tabs.get(source).clear();
      desired[source] = null;
      if (hadCard) pendingClears.add(source);
      if (limiter) limiter.cancelFor(source);
      if (hydrated) recompute();
      else push(true);
    } else if (hydrated) {
      recompute();
    }
    persist();
  }

  function handleStorageChange(changes, area) {
    if (area !== "local" || !changes) return;
    if (changes[ENABLED_KEY]) {
      const map = changes[ENABLED_KEY].newValue;
      for (const source of SOURCES) {
        const next = resolveEnabled(map, source);
        if (next !== enabled[source]) setEnabled(source, next);
      }
    }
    if (changes[SETTINGS_KEY]) {
      const next = resolveSettings(changes[SETTINGS_KEY].newValue);
      if (JSON.stringify(next) !== JSON.stringify(settings)) {
        settings = next;
        if (hydrated) recompute();
        persist();
      }
    }
    if (changes[DEBUG_KEY]) {
      debugTiming = changes[DEBUG_KEY].newValue === true;
      if (port) post({ t: "debug", debug: debugTiming });
    }
    let idsChanged = false;
    for (const source of SOURCES) {
      const key = clientIdKey(source);
      if (!changes[key]) continue;
      const value = clientIdToPersist(changes[key].newValue, source);
      if (typeof value === "string") clientIds[source] = value;
      else delete clientIds[source];
      idsChanged = true;
    }
    if (idsChanged && port) postHello();
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || typeof message !== "object") return false;
    switch (message.t) {
      case "presence-state":
        receiveDebug(message);
        handleState(message, sender);
        return false;
      case "presence-gone":
        receiveDebug(message);
        handleGone(message, sender);
        return false;
      case "presence-get-status":
        if (typeof sendResponse === "function") sendResponse(status());
        return false;
      case "presence-debug-report":
        if (debugTiming && message.entry && typeof message.entry === "object") appendDebug(message.entry);
        return false;
      case "presence-debug-log":
        return requestDebugLog(message, sendResponse);
      default:
        return false;
    }
  }

  function storedClientIds(stored) {
    const out = {};
    for (const source of SOURCES) {
      const value = clientIdToPersist(stored ? stored[clientIdKey(source)] : undefined, source);
      if (typeof value === "string") out[source] = value;
    }
    return out;
  }

  async function loadConfig() {
    let stored = null;
    try {
      stored = await api.storage.local.get([ENABLED_KEY, SETTINGS_KEY, DEBUG_KEY, ...SOURCES.map((source) => clientIdKey(source))]);
    } catch (_) {
      stored = null;
    }
    const map = stored && stored[ENABLED_KEY];
    for (const source of SOURCES) enabled[source] = resolveEnabled(map, source);
    settings = resolveSettings(stored && stored[SETTINGS_KEY]);
    debugTiming = Boolean(stored && stored[DEBUG_KEY] === true);
    clientIds = storedClientIds(stored);
  }

  function armWatchdog() {
    if (!api.alarms) return;
    const create = () => {
      try {
        api.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES, delayInMinutes: ALARM_PERIOD_MINUTES });
      } catch (_) {}
    };
    try {
      const getter = api.alarms.get;
      if (typeof getter !== "function") { create(); return; }
      const probed = getter.call(api.alarms, ALARM_NAME);
      if (probed && typeof probed.then === "function") {
        probed.then((existing) => { if (!existing) create(); }, create);
        return;
      }
      getter.call(api.alarms, ALARM_NAME, (existing) => { if (!existing) create(); });
    } catch (_) {}
  }

  async function start() {
    await loadConfig();
    if (api.tabs?.query && activeTabId === null) {
      try {
        const activeTabs = await api.tabs.query({ active: true, currentWindow: true });
        if (Array.isArray(activeTabs) && activeTabs.length && Number.isInteger(activeTabs[0].id)) {
          activeTabId = activeTabs[0].id;
        }
      } catch (_) {}
    }
    armWatchdog();
    // Open the local host as soon as the switches are known. Cache and tab
    // hydration stay local and finish before the first card is built, so no
    // first playback waits on unrelated metadata work to reach the worker.
    if (SOURCES.some((source) => enabled[source])) ensurePort();
    await loadTotals();
    await restore();
    // A worker restart loses the in-memory audible map while a tab may have
    // been playing before it suspended. Re-read audio state so a restored
    // playing tab keeps its liveness proof instead of expiring in five minutes.
    if (api.tabs?.query) {
      try {
        const allTabs = await api.tabs.query({});
        if (Array.isArray(allTabs)) {
          for (const tab of allTabs) {
            const id = tab && tab.id;
            if (!Number.isInteger(id)) continue;
            if (SOURCES.some((source) => tabs.get(source).has(id))) {
              audibleTabs.set(id, tab.audible === true);
            }
          }
        }
      } catch (_) {}
    }
    await loadListenSession();
    hydrated = true;
    recompute();
  }

  return {
    status,
    start,
    handleMessage,
    handleState,
    handleGone,
    handleTabRemoved,
    handleTabActivated,
    handleTabUpdated,
    handleAlarm,
    handleStorageChange,
  };
}

/**
 * Register the worker's handlers on a chrome-like API object.
 *
 * No runtime.onInstalled/onStartup handler: Chrome fires onInstalled with
 * reason "update" on every unpacked reload, so an install-time reset here
 * would wipe storage.local - the listening anchor and the mode setting.
 * Every listener is added synchronously before start(), because Chromium only
 * restores listeners registered on the first evaluation of the service worker.
 */
export function wire(worker, api) {
  api.runtime.onMessage.addListener((message, sender, sendResponse) =>
    worker.handleMessage(message, sender, sendResponse) === true
  );
  if (api.tabs?.onRemoved) api.tabs.onRemoved.addListener((tabId) => worker.handleTabRemoved(tabId));
  if (api.tabs?.onActivated) {
    api.tabs.onActivated.addListener((info) => worker.handleTabActivated(info ? info.tabId : undefined));
  }
  if (api.tabs?.onUpdated) {
    api.tabs.onUpdated.addListener((tabId, changeInfo) => worker.handleTabUpdated(tabId, changeInfo));
  }
  if (api.alarms?.onAlarm) api.alarms.onAlarm.addListener((alarm) => worker.handleAlarm(alarm));
  if (api.storage?.onChanged) api.storage.onChanged.addListener((changes, area) => worker.handleStorageChange(changes, area));
  return worker;
}

const chromeApi = typeof globalThis.chrome !== "undefined" ? globalThis.chrome : null;
export const hasChrome = Boolean(chromeApi && chromeApi.runtime && typeof chromeApi.runtime.connectNative === "function");

if (hasChrome) {
  const worker = createWorker({ chrome: chromeApi });
  wire(worker, chromeApi);
  worker.start();
}
