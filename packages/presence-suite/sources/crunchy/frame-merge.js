
import { HOST_NAME, resolveClientId } from "../../config.js";

const ALARM_NAME = "presence-watchdog";
const ALARM_PERIOD_MINUTES = 0.5;
const MAX_TEXT = 128;
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 8000;

export const FRAME_TTL_MS = 120000;
export const METADATA_FIELDS = [
  "series",
  "episodeTitle",
  "seasonNumber",
  "episodeNumber",
  "artworkUrl",
  "seriesUrl",
  "episodeUrl",
  "synopsis"
];
const VIDEO_FIELDS = ["duration", "position", "paused", "playbackRate"];

const chromeApi = typeof globalThis.chrome !== "undefined" ? globalThis.chrome : null;
export const hasChrome = Boolean(
  chromeApi && chromeApi.runtime && typeof chromeApi.runtime.connectNative === "function"
);


export function durationDisagrees(video, knownDuration) {
  if (!video) return false;
  const duration = Number(video.duration);
  const known = Number(knownDuration);
  if (!Number.isFinite(duration) || duration <= 0) return false;
  if (!Number.isFinite(known) || known <= 0) return false;
  return duration * 2 < known || duration > known * 2;
}

export function isAdBreak(video, knownDuration, hasIdentity = false) {
  if (!video || video.paused !== false) return false;
  return durationDisagrees(video, knownDuration) && !hasIdentity;
}

export function isEligible(tab) {
  if (!tab || tab.hasVideo === false) return false;
  return tab.paused === false || tab.visible !== false;
}

export function pickBestTab(tabs) {
  const list = Object.values(tabs || {}).filter(isEligible);
  if (!list.length) return null;
  const rank = (tab) => (tab.paused === false ? 2 : 1);
  const stamp = (tab) => tab.rankAt ?? tab.updatedAt ?? 0;
  list.sort((a, b) => {
    const byRank = rank(b) - rank(a);
    if (byRank !== 0) return byRank;
    return stamp(b) - stamp(a);
  });
  return list[0] || null;
}

export function pruneFrames(entry, now = Date.now()) {
  if (!entry) return entry;
  if (entry.restored === true) return entry;
  if (entry.top && now - entry.top.receivedAt > FRAME_TTL_MS) entry.top = null;
  const frames = entry.frames || {};
  for (const key of Object.keys(frames)) {
    if (now - frames[key].receivedAt > FRAME_TTL_MS) delete frames[key];
  }
  return entry;
}

const IDENTITY_FIELDS = [
  "series", "episodeTitle", "seasonNumber", "episodeNumber",
  "artworkUrl", "seriesUrl", "episodeUrl"
];

function identityKey(frame) {
  return JSON.stringify(IDENTITY_FIELDS.map((field) => frame[field]));
}

function hasIdentity(frame) {
  return IDENTITY_FIELDS.some((field) => frame[field] !== null && frame[field] !== undefined);
}

function collapsedDuration(duration, known) {
  return Number.isFinite(known) && known > 0 && duration > 0 && duration * 2 < known;
}

export function mergeFrame(entry, frame, now = Date.now()) {
  if (!entry) return entry;
  if (!entry.frames) entry.frames = {};
  const knownBefore = entry.knownDuration;
  const stored = {
    frameId: Number.isFinite(frame.frameId) ? frame.frameId : 0,
    series: frame.series ?? null,
    episodeTitle: frame.episodeTitle ?? null,
    seasonNumber: frame.seasonNumber ?? null,
    episodeNumber: frame.episodeNumber ?? null,
    artworkUrl: frame.artworkUrl ?? null,
    seriesUrl: frame.seriesUrl ?? null,
    episodeUrl: frame.episodeUrl ?? null,
    synopsis: frame.synopsis ?? null,
    duration: frame.duration ?? null,
    position: frame.position ?? null,
    paused: typeof frame.paused === "boolean" ? frame.paused : null,
    playbackRate: frame.playbackRate ?? null,
    hasVideo: frame.hasVideo === true,
    visible: frame.visible !== false,
    signals: Array.isArray(frame.signals) ? frame.signals : [],
    receivedAt: Number.isFinite(frame.receivedAt) ? frame.receivedAt : now
  };
  if (stored.frameId === 0) {
    const key = identityKey(stored);
    const changed = entry.lastTopIdentity !== undefined && entry.lastTopIdentity !== key;
    const reportedDuration = Number(stored.duration);
    if (Number.isFinite(reportedDuration) && reportedDuration >= 60) {
      if (changed || !collapsedDuration(reportedDuration, entry.knownDuration)) {
        entry.knownDuration = reportedDuration;
        entry.knownDurationIdentity = key;
      } else {
        stored.duration = entry.knownDuration;
      }
    } else if (changed) {
      entry.knownDurationIdentity = undefined;
    } else if (entry.knownDurationIdentity === undefined &&
        Number.isFinite(entry.knownDuration)) {
      entry.knownDurationIdentity = key;
    }
    entry.top = stored;
    entry.lastTopIdentity = key;
    if (changed) {
      if (entry.awaitingTop) entry.awaitingTop = false;
      else if (!stored.hasVideo) entry.awaitingVideo = true;
    }
  } else {
    const prev = entry.frames[stored.frameId];
    const pinned = entry.videoFrameId === 0 ? entry.top : entry.frames[entry.videoFrameId];
    const holdActive = entry.awaitingTop || entry.awaitingVideo;
    entry.frames[stored.frameId] = stored;
    const duration = Number(stored.duration);
    const topHasIdentity = Boolean(entry.top && hasIdentity(entry.top));
    const frameIdentity = hasIdentity(stored) ? identityKey(stored) : null;
    const identityMatch = frameIdentity !== null && topHasIdentity &&
      frameIdentity === entry.lastTopIdentity;
    const identityConflict = frameIdentity !== null && topHasIdentity &&
      frameIdentity !== entry.lastTopIdentity && stored.frameId === entry.videoFrameId;
    const adLike = !identityMatch && (isAdBreak(stored, knownBefore) ||
      (Number.isFinite(duration) && duration > 0 && duration < 60 &&
        Number.isFinite(knownBefore) && knownBefore > duration));
    const prevChanged = !adLike && prev && (
      identityKey(prev) !== identityKey(stored) ||
      (prev.hasVideo && stored.hasVideo && Number.isFinite(duration) &&
        duration !== Number(prev.duration))
    );
    const durationSignal = !adLike && Number.isFinite(knownBefore) &&
      Number.isFinite(duration) && duration > 0 && duration !== knownBefore;
    const opensHold = !holdActive && (identityConflict || (!frameIdentity && prevChanged));
    const releasesHold = entry.awaitingVideo &&
      (identityMatch || (!frameIdentity && (prevChanged || durationSignal)));
    const sameEpisodeAdvance = !holdActive && !prev && stored.hasVideo && pinned &&
      pinned.hasVideo && pinned.frameId !== stored.frameId && !adLike && !frameIdentity &&
      Number.isFinite(knownBefore) && duration === knownBefore &&
      Number.isFinite(stored.position) && Number.isFinite(pinned.position) &&
      stored.position > pinned.position;
    const collapsed = collapsedDuration(duration, knownBefore);
    const newEpisodeLength = releasesHold ||
      (identityMatch && entry.knownDurationIdentity !== entry.lastTopIdentity);
    if (Number.isFinite(duration) && duration > 0 &&
        (entry.knownDuration === undefined || duration === knownBefore ||
          identityMatch || opensHold || releasesHold) &&
        !(collapsed && !newEpisodeLength)) {
      entry.knownDuration = duration;
      if (identityMatch) entry.knownDurationIdentity = entry.lastTopIdentity;
    } else if (collapsed && identityMatch && duration >= 60) {
      stored.duration = knownBefore;
    }
    if (opensHold) {
      entry.videoFrameId = stored.frameId;
      entry.awaitingTop = true;
    } else if (releasesHold) {
      entry.videoFrameId = stored.frameId;
      entry.awaitingVideo = false;
    } else if (identityMatch || sameEpisodeAdvance) {
      entry.videoFrameId = stored.frameId;
    }
  }
  entry.updatedAt = Math.max(entry.updatedAt || 0, stored.receivedAt);
  if (frame.keepalive !== true) {
    entry.rankAt = Math.max(entry.rankAt || 0, stored.receivedAt);
  } else if (entry.rankAt === undefined) {
    entry.rankAt = entry.rankAt || 0;
  }
  pruneFrames(entry, now);
  return entry;
}

export function resolveTab(entry, now = Date.now()) {
  if (!entry) return null;
  pruneFrames(entry, now);
  if (entry.awaitingTop || entry.awaitingVideo) return null;

  const frames = [];
  if (entry.top) frames.push(entry.top);
  for (const frame of Object.values(entry.frames || {})) frames.push(frame);
  if (!frames.length) return null;

  const top = frames.find((frame) => frame.frameId === 0) || null;
  const byRecency = frames
    .slice()
    .sort((a, b) => b.receivedAt - a.receivedAt || a.frameId - b.frameId);
  const pinned = entry.videoFrameId === 0
    ? entry.top
    : entry.frames[entry.videoFrameId];
  const videoFrame =
    (pinned && pinned.hasVideo ? pinned : null) ||
    byRecency.find((frame) => frame.hasVideo) ||
    null;

  const pick = (field) => {
    if (top && top[field] !== null && top[field] !== undefined) return top[field];
    return null;
  };

  const resolved = {
    tabId: entry.tabId ?? null,
    pageUrl: entry.pageUrl ?? null,
    hasVideo: Boolean(videoFrame),
    adBreak: isAdBreak(videoFrame, entry.knownDuration, Boolean(videoFrame && hasIdentity(videoFrame))),
    timingUnresolved: durationDisagrees(videoFrame, entry.knownDuration) &&
      Boolean(videoFrame && hasIdentity(videoFrame)),
    visible: top ? top.visible !== false : byRecency[0].visible !== false,
    signals: [...new Set(frames.flatMap((frame) => frame.signals))],
    updatedAt: entry.updatedAt || 0,
    rankAt: entry.rankAt ?? entry.updatedAt ?? 0
  };
  for (const field of METADATA_FIELDS) resolved[field] = pick(field);
  for (const field of VIDEO_FIELDS) resolved[field] = videoFrame ? videoFrame[field] : null;
  return resolved;
}

export function isCrunchyrollPageUrl(raw) {
  if (typeof raw !== "string" || !raw) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    return /(^|\.)crunchyroll\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

export function isTrustedFrameUrl(frameUrl, tabUrl) {
  try {
    if (typeof frameUrl !== "string" || typeof tabUrl !== "string") return false;
    const frame = new URL(frameUrl);
    const tab = new URL(tabUrl);
    if (frame.protocol !== "https:" || tab.protocol !== "https:") return false;
    if (frame.origin !== tab.origin) return false;
    if (!/(^|\.)crunchyroll\.com$/i.test(frame.hostname)) return false;
    return /\/watch\/[A-Z0-9]+/i.test(frame.pathname + frame.search + frame.hash);
  } catch {
    return false;
  }
}

export function applyGoneToEntry(entry, frameId, scope = "frame", now = Date.now()) {
  if (!entry) return "delete";
  if (scope === "tab") return "delete";
  if (frameId === 0) entry.top = null;
  else if (entry.frames) delete entry.frames[frameId];
  pruneFrames(entry, now);
  const frames = [];
  if (entry.top) frames.push(entry.top);
  for (const frame of Object.values(entry.frames || {})) frames.push(frame);
  if (!frames.length) return "delete";
  return entry;
}

export const BOOT_SUPPRESS_MS = 60000;

export const PONG_TIMEOUT_MS = 10000;

export function isPongOverdue(lastPingAt, lastPongAt, now = Date.now(), timeoutMs = PONG_TIMEOUT_MS) {
  if (!Number.isFinite(lastPingAt) || lastPingAt <= 0) return false;
  if (Number.isFinite(lastPongAt) && lastPongAt >= lastPingAt) return false;
  return now - lastPingAt >= timeoutMs;
}

export const NO_URL_CLEAR_DELAY_MS = 1500;

export function isBlindReloadSignal(changeInfo) {
  if (!changeInfo || typeof changeInfo !== "object") return false;
  return changeInfo.status === "loading" || changeInfo.discarded === true;
}


