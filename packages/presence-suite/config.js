/**
 * Shared application identity for presence-suite.
 *
 * One extension, one native host, two sources: YouTube Music (LISTENING) and
 * Crunchyroll (WATCHING). Every source keeps the application ID it shipped
 * with; the host speaks both through SOURCE_META. A stored per-source ID only
 * overrides that source's built-in.
 *
 * Storage (no new permissions):
 *   local:   enabled = { crunchy: true, "youtube-music": true }
 *            clientId:<source> = a 17-20 digit override (optional)
 *            presenceStatus = last published status
 *            trackTotals = last known total per track, reused on a cold play
 *            displaySettings = { clock, listenButton, albumButton } (YouTube Music only),
 *                              { crunchyWatchButton, crunchySeriesButton, crunchyTimestamps } (Crunchyroll only)
 *            listenSession = one minimal-clock listening session (storage.local)
 *   session: presenceTabs = per-source tab snapshot across MV3 suspension
 * Old crpStatus / ytmpStatus keys are left untouched; v1 does not migrate.
 */

export const HOST_NAME = "com.nathwn12.presence_suite";

export const SOURCE_CRUNCHY = "crunchy";
export const SOURCE_YOUTUBE_MUSIC = "youtube-music";
export const SOURCES = Object.freeze([SOURCE_CRUNCHY, SOURCE_YOUTUBE_MUSIC]);

/** The two application IDs exactly as the source extensions shipped them. */
export const DEFAULT_CLIENT_IDS = Object.freeze({
  [SOURCE_CRUNCHY]: "1566530911514923188",
  [SOURCE_YOUTUBE_MUSIC]: "1566530911514923188",
});

/** Built-in ID for the single host hello and the legacy import surface. */
export const DEFAULT_CLIENT_ID = DEFAULT_CLIENT_IDS[SOURCE_YOUTUBE_MUSIC];

/** local key holding the per-source switch map. */
export const ENABLED_KEY = "enabled";
/** key holding the published status; mirrors bridge-status.STATUS_KEY. */
export const STATUS_KEY = "presenceStatus";
/** session key holding the tab snapshot. */
export const TABS_KEY = "presenceTabs";
/** local key holding the minimal clock's listening session. */
export const LISTEN_SESSION_KEY = "listenSession";
/** local key holding the last known total per track; keyed by source + identity. */
export const TOTALS_KEY = "trackTotals";

/** Desktop IPC is the only transport. */
export const TRANSPORT_IPC = "ipc";
export const DEFAULT_TRANSPORT = TRANSPORT_IPC;
export const TRANSPORT_KEY = "transport";

/** One local record for YouTube Music's display choices; read and written whole. */
export const SETTINGS_KEY = "displaySettings";

/** local key for the opt-in timing diagnostics switch. */
export const DEBUG_KEY = "debugTiming";
/** local key holding the browser-side timing ring. */
export const DEBUG_LOG_KEY = "debugTimingLog";
/** cap on browser-side timing entries. */
export const DEBUG_LOG_MAX = 500;
/** default number of timing lines shown in options. */
export const DEBUG_LOG_VIEW = 200;

/** Minimal is one YouTube Music listening-session uptime clock; detailed tracks the song. */
export const CLOCK_MINIMAL = "minimal";
export const CLOCK_DETAILED = "detailed";

/** Applied on a fresh install and to every missing or corrupt stored field. */
export const DEFAULT_SETTINGS = Object.freeze({
  clock: CLOCK_DETAILED,
  listenButton: false,
  albumButton: false,
  crunchyWatchButton: true,
  crunchySeriesButton: true,
  crunchyTimestamps: true,
});

/** Source registry: activity type, display copy, trusted host, application ID. */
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

/** The source whose page this is; null for anything untrusted. */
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

/** The stored override when it is a real application ID, else that source's built-in. */
export function resolveClientId(stored, source = SOURCE_YOUTUBE_MUSIC) {
  const text = trimmed(stored);
  if (isValidClientId(text)) return text;
  return DEFAULT_CLIENT_IDS[source] ?? DEFAULT_CLIENT_ID;
}

/**
 * What the options form persists: a valid override, null to clear it back to
 * the source's built-in, or undefined for junk input.
 */
export function clientIdToPersist(input, source = SOURCE_YOUTUBE_MUSIC) {
  const text = trimmed(input);
  if (!text) return null;
  if (!isValidClientId(text)) return undefined;
  return text === (DEFAULT_CLIENT_IDS[source] ?? DEFAULT_CLIENT_ID) ? null : text;
}

/** The local key that stores one source's application-ID override. */
export function clientIdKey(source) {
  return "clientId:" + source;
}

/** Desktop IPC, always: any stored value resolves to ipc. */
export function resolveTransport() {
  return TRANSPORT_IPC;
}

/**
 * Presence for a source is on unless its flag is explicitly false.
 * With a source argument the stored enabled map is read; without one the
 * legacy boolean form keeps the original identity logic.
 */
export function resolveEnabled(stored, source) {
  if (source !== undefined) {
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return true;
    return stored[source] !== false;
  }
  return stored !== false;
}

/** A complete per-source switch map with both sources defaulted on. */
export function enabledMap(stored) {
  const out = {};
  for (const source of SOURCES) out[source] = resolveEnabled(stored, source);
  return out;
}

/**
 * Resolve one display record from one read. A partial record keeps the
 * defaults for its missing fields; a corrupt record keeps all of them. Every
 * valid stored value wins over its default, so junk never half-applies a
 * display choice.
 */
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

/** Merge browser and host timing lines by timestamp, newest last. */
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
