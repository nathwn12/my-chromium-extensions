
import { SOURCE_CRUNCHY, SOURCE_META } from "../../config.js";

const MAX_TEXT = 128;
const MAX_URL = 512;

export function clampText(value, max = MAX_TEXT) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || text.length < 2) return null;
  return text.length > max ? text.slice(0, max) : text;
}

function imageUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    const out = url.toString();
    return out.length > MAX_URL ? null : out;
  } catch {
    return null;
  }
}

export function pickButtonUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (!/(^|\.)crunchyroll\.com$/i.test(url.hostname)) return null;
    const out = url.toString();
    return out.length > MAX_URL ? null : out;
  } catch {
    return null;
  }
}

function episodeBadge(state) {
  const season = state.seasonNumber !== null && state.seasonNumber !== undefined &&
    Number.isFinite(Number(state.seasonNumber))
    ? Number(state.seasonNumber)
    : null;
  const episode = state.episodeNumber !== null && state.episodeNumber !== undefined &&
    Number.isFinite(Number(state.episodeNumber))
    ? Number(state.episodeNumber)
    : null;
  if (season !== null && episode !== null) return { label: `S${season}E${episode}`, season };
  if (episode !== null) return { label: `E${episode}`, season };
  if (season !== null) return { label: `S${season}`, season };
  return { label: null, season };
}

export function buildActivity(state, now, options) {
  const opts = options && typeof options === "object" ? options : {};
  if (!state || typeof state !== "object") return null;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const meta = SOURCE_META[SOURCE_CRUNCHY];

  const series = clampText(state.series);
  const episodeTitle = clampText(state.episodeTitle);
  const details = series || episodeTitle;
  if (!details) return null;

  const { label: badge, season } = episodeBadge(state);
  const line = [];
  if (badge) line.push(badge);
  if (episodeTitle && episodeTitle !== details) line.push(episodeTitle);
  const stateLine = line.length ? clampText(line.join(" - ")) : null;

  const activity = { type: meta.type, details };
  if (stateLine) activity.state = stateLine;

  const artwork = imageUrl(state.artworkUrl);
  if (artwork) {
    activity.assets = { large_image: artwork };
    if (series) {
      const tooltip = season !== null ? `${series} · S${season}` : series;
      const largeText = clampText(tooltip);
      if (largeText) activity.assets.large_text = largeText;
    }
  }

  const buttons = [];
  const episodeUrl = pickButtonUrl(state.episodeUrl) || pickButtonUrl(state.pageUrl);
  const seriesUrl = pickButtonUrl(state.seriesUrl);
  if (opts.watchButton !== false && episodeUrl) buttons.push({ label: meta.buttonLabel, url: episodeUrl });
  if (opts.seriesButton !== false && seriesUrl) buttons.push({ label: "View Series", url: seriesUrl });
  if (buttons.length) activity.buttons = buttons.slice(0, 2);

  const position = state.position === null || state.position === undefined || state.position === ""
    ? Number.NaN
    : Number(state.position);
  const duration = Number(state.duration);
  if (
    opts.timestamps !== false &&
    state.timingUnresolved !== true &&
    Number.isFinite(duration) && duration > 0 && Number.isFinite(position)
  ) {
    const durationSec = Math.floor(duration);
    if (durationSec >= 1) {
      const elapsedSec = Math.min(Math.max(0, Math.floor(position)), durationSec - 1);
      const atSec = Math.floor(at / 1000);
      activity.timestamps = {
        start: atSec - elapsedSec,
        end: atSec + (durationSec - elapsedSec),
      };
    }
  }

  return activity;
}
