
export const HOST_NAME = "com.nathwn12.presence_suite";

export const SOURCE_CRUNCHY = "crunchy";
export const SOURCE_YOUTUBE_MUSIC = "youtube-music";
export const SOURCES = Object.freeze([SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC]);

export const DEFAULT_CLIENT_IDS = Object.freeze({
  [SOURCE_CRUNCHY]: "1566530911514923188",
  [SOURCE_YOUTUBE_MUSIC]: "1566530911514923188",
});

export const DEFAULT_CLIENT_ID = DEFAULT_CLIENT_IDS[SOURCE_YOUTUBE_MUSIC];

export const ENABLED_KEY = "enabled";
export const STATUS_KEY = "presenceStatus";
export const TABS_KEY = "presenceTabs";
export const LISTEN_SESSION_KEY = "listenSession";
export const TOTALS_KEY = "trackTotals";

export const TRANSPORT_IPC = "ipc";
export const DEFAULT_TRANSPORT = TRANSPORT_IPC;
export const TRANSPORT_KEY = "transport";

export const SETTINGS_KEY = "displaySettings";

export const DEBUG_KEY = "debugTiming";
export const DEBUG_LOG_KEY = "debugTimingLog";
export const DEBUG_LOG_MAX = 500;
export const DEBUG_LOG_VIEW = 200;

export const CLOCK_MINIMAL = "minimal";
export const CLOCK_DETAILED = "detailed";

export const DEFAULT_SETTINGS = Object.freeze({
  clock: CLOCK_DETAILED,
  listenButton: false,
  albumButton: false,
  crunchyWatchButton: true,
  crunchySeriesButton: true,
  crunchyTimestamps: true,
});

export const SOURCE_META = Object.freeze({
  [SOURCE_YOUTUBE_MUSIC]: Object.freeze({
    type: 2,
    name: "YouTube Music",
    label: "YouTube Music",
    buttonLabel: "Listen on YouTube Music",
    host: "music.youtube.com",
    clientId: DEFAULT_CLIENT_IDS[SOURCE_YOUTUBE_MUSIC],
  }),
  [SOURCE_CRUNCHY]: Object.freeze({
    type: 3,
    name: "Crunchyroll",
    label: "Crunchyroll",
    buttonLabel: "Watch on Crunchyroll",
    host: "crunchyroll.com",
    clientId: DEFAULT_CLIENT_IDS[SOURCE_CRUNCHY],
  }),
});

const CLIENT_ID_RE = /^[0-9]{17,20}$/;

const trimmed = (value) => (typeof value === "string" ? value.trim() : "");
const isValidClientId = (value) => CLIENT_ID_RE.test(value);

export function sourceForUrl(url) {
  if (typeof url !== "string") return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "music.youtube.com") return SOURCE_YOUTUBE_MUSIC;
  if (host === "crunchyroll.com" || host.endsWith(".crunchyroll.com")) return SOURCE_CRUNCHY;
  return null;
}

export function resolveClientId(stored, source = SOURCE_YOUTUBE_MUSIC) {
  const text = trimmed(stored);
  if (isValidClientId(text)) return text;
  return DEFAULT_CLIENT_IDS[source] ?? DEFAULT_CLIENT_ID;
}

export function clientIdToPersist(input, source = SOURCE_YOUTUBE_MUSIC) {
  const text = trimmed(input);
  if (!text) return null;
  if (!isValidClientId(text)) return undefined;
  return text === (DEFAULT_CLIENT_IDS[source] ?? DEFAULT_CLIENT_ID) ? null : text;
}

export function clientIdKey(source) {
  return "clientId:" + source;
}

export function resolveTransport() {
  return TRANSPORT_IPC;
}

export function resolveEnabled(stored, source) {
  if (source !== undefined) {
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return true;
    return stored[source] !== false;
  }
  return stored !== false;
}

export function enabledMap(stored) {
  const out = {};
  for (const source of SOURCES) out[source] = resolveEnabled(stored, source);
  return out;
}

export function resolveSettings(stored) {
  const fallback = { ...DEFAULT_SETTINGS };
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return fallback;
  return {
    clock: stored.clock === CLOCK_DETAILED || stored.clock === CLOCK_MINIMAL ? stored.clock : fallback.clock,
    listenButton: typeof stored.listenButton === "boolean" ? stored.listenButton : fallback.listenButton,
    albumButton: typeof stored.albumButton === "boolean" ? stored.albumButton : fallback.albumButton,
    crunchyWatchButton: typeof stored.crunchyWatchButton === "boolean" ? stored.crunchyWatchButton : fallback.crunchyWatchButton,
    crunchySeriesButton: typeof stored.crunchySeriesButton === "boolean" ? stored.crunchySeriesButton : fallback.crunchySeriesButton,
    crunchyTimestamps: typeof stored.crunchyTimestamps === "boolean" ? stored.crunchyTimestamps : fallback.crunchyTimestamps,
  };
}

export function mergeDebugLines(browser, host, limit = DEBUG_LOG_VIEW) {
  const clean = (entry) => {
    if (!entry || typeof entry !== "object") return null;
    const ts = Number(entry.ts);
    return Number.isFinite(ts) ? { ...entry, ts } : null;
  };
  const lines = [];
  if (Array.isArray(browser)) {
    for (const entry of browser) {
      const line = clean(entry);
      if (line) lines.push(line);
    }
  }
  if (Array.isArray(host)) {
    for (const entry of host) {
      const line = clean(entry);
      if (line) lines.push(line);
    }
  }
  lines.sort((a, b) => a.ts - b.ts);
  const cap = Number.isInteger(limit) && limit > 0 ? limit : DEBUG_LOG_VIEW;
  return lines.slice(-cap);
}
