/**
 * Crunchyroll activity builder adapter for presence-suite.
 *
 * Pure and settings-free: buildActivity(state, now) turns one merged tab state
 * into a WATCHING (type 3) SET_ACTIVITY payload, or null when the page gave us
 * nothing showable. There is deliberately no third argument. Display settings
 * belong to YouTube Music only; this module imports no clock or option flag,
 * and the two-parameter signature is the whole boundary — a setting could not
 * reach this card without an explicit signature change, which the arity guard
 * in test/per-site-settings.test.mjs would catch.
 *
 * Every visible value comes from the extractor: the series name in details,
 * the season/episode badge and episode title in state, the JSON-LD artwork as
 * the cover, and the episode/series URLs as buttons. Missing values are
 * omitted, never filled with a placeholder. Both timestamps go out whenever
 * a finite position and duration exist, so Discord draws the progress bar
 * itself; no progress clock is duplicated into the text lines.
 */

import { SOURCE_CRUNCHY, SOURCE_META } from "../../config.js";

const MAX_TEXT = 128;
const MAX_URL = 512;

/** Collapse whitespace, drop empties and single chars, hard-cap at 128 characters. */
export function clampText(value, max = MAX_TEXT) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || text.length < 2) return null;
  return text.length > max ? text.slice(0, max) : text;
}

/** Discord accepts an https image URL; unlike a button it is not host-pinned. */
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

/** Only an https Crunchyroll watch/series page may become a Discord button. */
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

/** Whole-number season/episode from the extractor; null fields stay absent. */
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

/** SET_ACTIVITY payload for one merged tab state, or null when unshowable. */
export function buildActivity(state, now) {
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

  // No small_image: the app has no uploaded Discord asset key for a
  // Crunchyroll mark, the extractor provides no second image, and a local icon
  // file is not an RPC asset key. The YouTube Music card uses only large_image.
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
  if (episodeUrl) buttons.push({ label: meta.buttonLabel, url: episodeUrl });
  if (seriesUrl) buttons.push({ label: "View Series", url: seriesUrl });
  if (buttons.length) activity.buttons = buttons.slice(0, 2);

  const position = state.position === null || state.position === undefined || state.position === ""
    ? Number.NaN
    : Number(state.position);
  const duration = Number(state.duration);
  if (Number.isFinite(duration) && duration > 0 && Number.isFinite(position)) {
    const durationSec = Math.floor(duration);
    if (durationSec >= 1) {
      // Discord's clock is wall time: start is when this episode began, end is
      // start + the real length. Stop one whole second short at the boundary
      // so the pair is never born expired; the span still reads the full
      // duration and Discord, not the text, draws the bar.
      const elapsedSec = Math.max(0, Math.floor(position));
      const atSec = Math.min(elapsedSec, durationSec - 1);
      const baseMs = Math.floor(at / 1000) * 1000;
      activity.timestamps = {
        start: Math.round(baseMs - atSec * 1000),
        end: Math.round(baseMs + (durationSec - atSec) * 1000),
      };
    }
  }

  return activity;
}
