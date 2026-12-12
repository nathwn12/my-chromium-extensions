
import { CLOCK_MINIMAL, SOURCE_META, SOURCE_YOUTUBE_MUSIC, sourceForUrl } from "./config.js";

const MAX_TEXT = 128;
const MAX_BUTTON_LABEL = 32;
const MAX_BUTTON_URL = 512;
export const SAMPLE_SKEW_MS = 5000;
export const RATE_EPSILON = 0.01;

export const LONG_DURATION_NO_END_SECONDS = 1800;

const RATE_BIAS_LIMIT_MS = 1250;

function sampledBiasMs(state) {
  const rate = state.playbackRate;
  if (typeof rate !== "number" || !Number.isFinite(rate) || Math.abs(rate - 1) <= RATE_EPSILON) return 0;
  const limit = RATE_BIAS_LIMIT_MS;
  const bias = Math.max(-limit, Math.min(limit, (1 - rate) * limit));
  const position = Number(state.position);
  if (!Number.isFinite(position)) return bias;
  const played = Math.floor(Math.max(0, position)) * 1000;
  return Math.max(-played, Math.min(played, bias));
}

export const STATUS_DISPLAY_STATE = 1;

export function clampText(value, max = MAX_TEXT) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  const points = [...text];
  if (text.length < 2) return null;
  return points.length > max ? points.slice(0, max).join("") : text;
}

function httpsUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function pickButtonUrl(raw) {
  if (sourceForUrl(raw) !== SOURCE_YOUTUBE_MUSIC) return null;
  const url = httpsUrl(raw);
  if (!url || url.length > MAX_BUTTON_URL) return null;
  return url;
}

const WATCH_ID = /^[A-Za-z0-9_-]{11}$/;
const ALBUM_PATH = "/browse/MPRE";
const ARTIST_PATH = "/channel/";

function pathShapedUrl(raw, prefix) {
  const url = pickButtonUrl(raw);
  if (!url) return null;
  try {
    return new URL(url).pathname.startsWith(prefix) ? url : null;
  } catch {
    return null;
  }
}

function albumPageUrl(raw) {
  return pathShapedUrl(raw, ALBUM_PATH);
}

function artistPageUrl(raw) {
  return pathShapedUrl(raw, ARTIST_PATH);
}

function watchPageUrl(raw) {
  const url = pickButtonUrl(raw);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.pathname !== "/watch") return null;
    return WATCH_ID.test(parsed.searchParams.get("v") || "") ? url : null;
  } catch {
    return null;
  }
}

export function buildActivity(sourceOrState, stateOrNow, nowArgOrOptions, optionsArg) {
  let state;
  let now;
  let options;
  if (typeof sourceOrState === "string") {
    if (sourceOrState !== SOURCE_YOUTUBE_MUSIC) return null;
    state = stateOrNow;
    now = typeof nowArgOrOptions === "number" ? nowArgOrOptions : Date.now();
    options = optionsArg;
  } else {
    state = sourceOrState;
    now = typeof stateOrNow === "number" ? stateOrNow : Date.now();
    options = nowArgOrOptions;
  }
  if (!options || typeof options !== "object") options = {};
  const meta = SOURCE_META[SOURCE_YOUTUBE_MUSIC];
  if (!state || typeof state !== "object") return null;

  const sampledAt =
    typeof state.at === "number" && Number.isFinite(state.at) ? state.at : null;
  const sample =
    sampledAt !== null && sampledAt - now <= SAMPLE_SKEW_MS ? sampledAt : now;
  const anchor = sample - sampledBiasMs(state);

  const details = clampText(state.title);
  if (!details) return null;

  const channel = clampText(state.channel);
  const album = clampText(state.album);

  const trackUrl = watchPageUrl(state.trackUrl);
  const artistUrl = artistPageUrl(state.artistUrl);
  const albumUrl = albumPageUrl(state.albumUrl);

  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const artwork = httpsUrl(state.artworkUrl);
  const albumInTooltip = Boolean(artwork) && Boolean(album) &&
    !same(album, details) && !same(album, meta.name) && !(channel && same(album, channel));
  let stateLine;
  if (channel && !same(channel, details) && !same(channel, meta.name)) {
    const beside = options.clock !== CLOCK_MINIMAL && !albumInTooltip && album &&
      !same(album, details) && !same(album, channel) && !same(album, meta.name);
    stateLine = beside ? clampText(`${channel} - ${album}`, MAX_TEXT) || channel : channel;
  } else if (album && !same(album, details) && !same(album, meta.name)) {
    stateLine = album;
  } else {
    stateLine = meta.label;
  }

  const distinct = (text) =>
    Boolean(text) && !same(text, details) && !same(text, stateLine) && !same(text, meta.name);

  const activity = {
    name: meta.name,
    type: meta.type,
    details,
  };
  activity.state = stateLine;
  activity.status_display_type = STATUS_DISPLAY_STATE;

  if (artwork) {
    activity.assets = { large_image: artwork };
    const views =
      typeof state.views === "string" && state.views.trim()
        ? state.views.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT)
        : null;
    if (distinct(album)) {
      activity.assets.large_text = album;
    } else if (distinct(views)) {
      activity.assets.large_text = views;
    }
  }

  const label = clampText(meta.buttonLabel, MAX_BUTTON_LABEL);
  const primaryUrl = trackUrl || watchPageUrl(state.pageUrl);
  const buttons = [];
  if (options.listenButton !== false && primaryUrl && label) buttons.push({ label, url: primaryUrl });
  if (options.albumButton !== false && albumUrl) {
    buttons.push({ label: clampText("View album", MAX_BUTTON_LABEL), url: albumUrl });
  } else if (options.albumButton !== false && artistUrl) {
    buttons.push({ label: clampText("View artist", MAX_BUTTON_LABEL), url: artistUrl });
  }
  if (buttons.length) activity.buttons = buttons;

  const duration = Number(state.duration);
  const position = state.position === null || state.position === undefined || state.position === ""
    ? Number.NaN
    : Number(state.position);
  if (
    state.paused === false &&
    Number.isFinite(duration) && duration > 0 &&
    Number.isFinite(position)
  ) {
    const seconds = Math.floor(duration);
    if (seconds >= 1) {
      if (options.clock === CLOCK_MINIMAL) {
        const remembered = options.start;
        if (Number.isInteger(remembered) && remembered > 0) {
          activity.timestamps = { start: remembered };
        }
      } else {
        const clamped = Math.min(Math.max(position, 0), duration);
        const atEnd = Math.floor(clamped) >= seconds;
        const start = atEnd
          ? Math.floor(anchor / 1000)
          : Math.floor(anchor / 1000) - Math.floor(clamped);
        const rate = state.playbackRate;
        const scaled = typeof rate === "number" && Number.isFinite(rate) &&
          rate > 0 && Math.abs(rate - 1) > RATE_EPSILON
          ? Math.floor(seconds / rate)
          : seconds;
        const end = start + scaled;
        if (end > start && end > Math.floor(anchor / 1000)) {
          activity.timestamps = duration > LONG_DURATION_NO_END_SECONDS ? { start } : { start, end };
        }
      }
    }
  }

  return activity;
}
