
export const HOST_NAME = "com.nathwn12.youtube_music_presence";
export const DEFAULT_CLIENT_ID = "1566530911514923188";

export const ENABLED_KEY = "enabled";

export const TRANSPORT_IPC = "ipc";
export const DEFAULT_TRANSPORT = TRANSPORT_IPC;

export const TRANSPORT_KEY = "transport";

export const SOURCE_YOUTUBE_MUSIC = "youtube-music";

export const SOURCE_META = Object.freeze({
  "youtube-music": {
    type: 2,
    name: "YouTube Music",
    label: "YouTube Music",
    buttonLabel: "Listen on YouTube Music",
  },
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
  return parsed.hostname.toLowerCase() === "music.youtube.com"
    ? SOURCE_YOUTUBE_MUSIC
    : null;
}

export function resolveClientId(stored) {
  const text = trimmed(stored);
  return isValidClientId(text) ? text : DEFAULT_CLIENT_ID;
}

export function clientIdToPersist(input) {
  const text = trimmed(input);
  if (!text) return null;
  if (!isValidClientId(text)) return undefined;
  return text === DEFAULT_CLIENT_ID ? null : text;
}

export function resolveTransport() {
  return TRANSPORT_IPC;
}

export function resolveEnabled(stored) {
  return stored !== false;
}
