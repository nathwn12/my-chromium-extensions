import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildActivity as buildYoutube,
  clampText as clampYoutube,
  pickButtonUrl as pickYoutubeButton,
} from "../activity.js";
import {
  buildActivity as buildCrunchy,
  clampText as clampCrunchy,
  pickButtonUrl as pickCrunchyButton,
} from "../sources/crunchy/activity.js";
import { CLOCK_DETAILED, CLOCK_MINIMAL } from "../config.js";

const NOW = 1700000000000;
const SEC = Math.floor(NOW / 1000);

// Mutation: remove the text.slice(0, max) cap from youtube clampText.
test("youtube activity: title and state hard-cap at 128 chars; short titles are unshowable", () => {
  const activity = buildYoutube({ title: "T".repeat(300), channel: "C".repeat(300) }, NOW);
  assert.equal(activity.details.length, 128);
  assert.equal(activity.state.length, 128);
  assert.equal(clampYoutube("A".repeat(200)).length, 128);
  assert.equal(clampYoutube("A"), null);
  assert.equal(buildYoutube({ title: "A" }, NOW), null);
});

// Mutation: slice by UTF-16 code unit and leave a lone surrogate at the cap.
test("youtube clamp truncates on code points, never splitting an emoji", () => {
  const song = "A".repeat(126) + "😀😀";
  assert.equal(clampYoutube(song), song, "128 code points stay intact");
  const activity = buildYoutube({ title: "A".repeat(127) + "😀" }, NOW);
  assert.equal(activity.details, "A".repeat(127) + "😀");
  assert.equal(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(activity.details), true);
});

// Mutation: replace Math.floor(duration) with a rate-scaled duration for seconds.
test("youtube activity: start/end maths at position 0 and mid-episode keep the real duration", () => {
  const base = { title: "Song", channel: "Artist", paused: false, duration: 240, at: NOW };
  const atZero = buildYoutube({ ...base, position: 0 }, NOW);
  assert.deepEqual(atZero.timestamps, { start: SEC, end: SEC + 240 });
  const mid = buildYoutube({ ...base, position: 60 }, NOW);
  assert.deepEqual(mid.timestamps, { start: SEC - 60, end: SEC + 180 });
  assert.equal(mid.timestamps.end - mid.timestamps.start, 240);
});

// Mutation: change the repeat-boundary test from >= to >.
test("youtube activity: at/past the end the start rolls over, end stays future, total stays real", () => {
  const base = { title: "Song", channel: "Artist", paused: false, duration: 240, at: NOW };
  for (const position of [240, 300, 10000]) {
    const activity = buildYoutube({ ...base, position }, NOW);
    assert.deepEqual(activity.timestamps, { start: SEC, end: SEC + 240 }, "position " + position);
    assert.ok(activity.timestamps.end > SEC);
    assert.equal(activity.timestamps.end - activity.timestamps.start, 240);
  }
});

// Mutation: drop "if (!details) return null" from youtube buildActivity.
test("youtube activity: null when there is nothing showable", () => {
  assert.equal(buildYoutube(null, NOW), null);
  assert.equal(buildYoutube({ title: "   " }, NOW), null);
  assert.equal(buildYoutube("crunchy", { title: "Song" }, NOW), null);
});

// Mutation: change "else if (artistUrl)" to "if (artistUrl)", emitting three buttons.
test("youtube activity: at most two buttons, https and music host only", () => {
  assert.equal(pickYoutubeButton("http://music.youtube.com/watch?v=abc12345678"), null);
  assert.equal(pickYoutubeButton("https://music.youtube.com.evil.com/watch?v=abc12345678"), null);
  const activity = buildYoutube({
    title: "Song",
    channel: "Artist",
    trackUrl: "https://music.youtube.com/watch?v=abc12345678",
    albumUrl: "https://music.youtube.com/browse/MPREabc",
    artistUrl: "https://music.youtube.com/channel/UCabc123",
    pageUrl: "https://music.youtube.com/browse/MPREabc",
  }, NOW);
  assert.equal(activity.buttons.length, 2);
  assert.deepEqual(activity.buttons.map((button) => button.label), [
    "Listen on YouTube Music",
    "View album",
  ]);
  for (const button of activity.buttons) {
    assert.match(button.url, /^https:\/\/music\.youtube\.com\//);
  }
  const httpOnly = buildYoutube({
    title: "Song",
    trackUrl: "http://music.youtube.com/watch?v=abc12345678",
    pageUrl: "http://music.youtube.com/watch?v=abc12345678",
    albumUrl: "http://music.youtube.com/browse/MPREabc",
  }, NOW);
  assert.equal(httpOnly.buttons, undefined);
});

// Mutation: remove the 128-char slice in the crunchy clampText.
test("crunchy activity: title and state clamp to 128, empty titles are unshowable", () => {
  assert.equal(clampCrunchy("A".repeat(200)).length, 128);
  assert.equal(clampCrunchy("A"), null);
  const activity = buildCrunchy({ series: "S".repeat(200), episodeTitle: "E".repeat(200) }, NOW);
  assert.equal(activity.details.length, 128);
  assert.ok(activity.state.length <= 128);
  assert.equal(buildCrunchy({ series: null, episodeTitle: " " }, NOW), null);
});

// Mutation: put the progress clock back in state, or concatenate the series
// and episode into details instead of keeping the series name alone.
test("crunchy activity: details is the series and state is badge plus episode title", () => {
  const activity = buildCrunchy({
    series: "Series", episodeTitle: "Beerus", seasonNumber: 1, episodeNumber: 8,
    paused: false, duration: 240, position: 60,
  }, NOW);
  assert.equal(activity.type, 3);
  assert.equal(activity.details, "Series");
  assert.equal(activity.state, "S1E8 - Beerus");
  assert.equal(activity.state.includes("/"), false, "no progress clock in the state line");
});

// Mutation: use durationSec as the fallback when position is missing instead of 0.
test("crunchy activity: start/end maths at 0 and mid-episode keep the real duration", () => {
  const base = { series: "Series", paused: false, duration: 240 };
  const zero = buildCrunchy({ ...base, position: 0 }, NOW);
  assert.deepEqual(zero.timestamps, { start: SEC, end: SEC + 240 });
  const mid = buildCrunchy({ ...base, position: 60 }, NOW);
  assert.deepEqual(mid.timestamps, { start: SEC - 60, end: SEC + 180 });
  assert.equal(mid.timestamps.end - mid.timestamps.start, 240);
});

// Mutation: drop Math.min(reportedSec, durationSec - 1) and use reportedSec directly.
test("crunchy activity: at/past the end the end stays future and the total stays the real duration", () => {
  for (const position of [240, 300, 10000]) {
    const activity = buildCrunchy(
      { series: "Series", paused: false, duration: 240, position },
      NOW
    );
    assert.equal(activity.timestamps.end - activity.timestamps.start, 240, "position " + position);
    assert.ok(activity.timestamps.end > SEC, "position " + position);
  }
});

// Mutation: drop "if (!details) return null" from crunchy buildActivity.
test("crunchy activity: null when no series or episode title is showable", () => {
  assert.equal(buildCrunchy(null, NOW), null);
  assert.equal(buildCrunchy({}, NOW), null);
  assert.equal(buildCrunchy({ series: " ", episodeTitle: null }, NOW), null);
});

// Mutation: raise the buttons.slice(0, 2) cap to 3 and add a pageUrl button.
test("crunchy activity: at most two buttons and https crunchyroll URLs only", () => {
  assert.equal(pickCrunchyButton("http://www.crunchyroll.com/watch/G6VU774M5/x"), null);
  assert.equal(pickCrunchyButton("https://evil.example/watch/G6VU774M5"), null);
  const both = buildCrunchy({
    series: "Series",
    seriesUrl: "https://www.crunchyroll.com/series/G6VU774M5",
    episodeUrl: "https://www.crunchyroll.com/watch/G6VU774M5/x",
    pageUrl: "https://www.crunchyroll.com/watch/G6VU774M5/y",
  }, NOW);
  assert.equal(both.buttons.length, 2);
  assert.deepEqual(both.buttons.map((button) => button.label), ["Watch on Crunchyroll", "View Series"]);
  for (const button of both.buttons) {
    assert.match(button.url, /^https:\/\/[^/]*crunchyroll\.com\//);
  }
  const one = buildCrunchy({
    series: "Series",
    episodeUrl: "https://www.crunchyroll.com/watch/G6VU774M5/x",
  }, NOW);
  assert.deepEqual(one.buttons.map((button) => button.label), ["Watch on Crunchyroll"]);
});

const SAMPLE = {
  title: "Song",
  channel: "Artist",
  mediaId: "abc12345678",
  trackUrl: "https://music.youtube.com/watch?v=abc12345678",
  albumUrl: "https://music.youtube.com/browse/MPREabc",
  paused: false,
  duration: 240,
  position: 60,
  at: NOW,
};

test("youtube detailed: a known album with no artwork reaches the state line beside the artist", () => {
  const withAlbum = { ...SAMPLE, album: "Album Name" };
  const detailed = buildYoutube(withAlbum, NOW, {
    clock: CLOCK_DETAILED, listenButton: false, albumButton: false,
  });
  assert.equal(detailed.state, "Artist - Album Name", "the only free text slot carries both");
  assert.equal("buttons" in detailed, false, "independent button switches still drop both buttons");
  assert.equal("assets" in detailed, false, "no artwork means no tooltip");
  assert.deepEqual(detailed.timestamps, { start: SEC - 60, end: SEC + 180 });

  const minimal = buildYoutube(withAlbum, NOW, {
    clock: CLOCK_MINIMAL, listenButton: false, albumButton: false, start: SEC,
  });
  assert.equal(minimal.state, "Artist", "Mode 1 metadata is unchanged");

  const artwork = buildYoutube({
    ...withAlbum, artworkUrl: "https://lh3.googleusercontent.com/cover",
  }, NOW, { clock: CLOCK_DETAILED });
  assert.equal(artwork.state, "Artist", "artist priority is preserved with artwork");
  assert.equal(artwork.assets.large_text, "Album Name", "the cover tooltip still owns the album");

  const duplicate = buildYoutube({ ...withAlbum, album: "Artist" }, NOW, { clock: CLOCK_DETAILED });
  assert.equal(duplicate.state, "Artist", "an album equal to the artist is not duplicated");

  const long = buildYoutube({
    ...withAlbum, channel: "A".repeat(120), album: "B".repeat(120),
  }, NOW, { clock: CLOCK_DETAILED });
  assert.ok(long.state.length <= 128, "the combined line still fits Discord");
  assert.ok(long.state.startsWith("A"), "the artist keeps priority when truncated");
});

// Mutation: emit an end under the minimal clock, or add the end by rebuilding
// the pair from the current position instead of using the remembered anchor.
test("youtube display options: minimal is start-only, detailed keeps today's exact pair", () => {
  const minimal = buildYoutube(SAMPLE, NOW, {
    clock: CLOCK_MINIMAL, listenButton: true, albumButton: true, start: SEC,
  });
  assert.deepEqual(minimal.timestamps, { start: SEC });
  assert.equal("end" in minimal.timestamps, false);

  const detailed = buildYoutube(SAMPLE, NOW, {
    clock: CLOCK_DETAILED, listenButton: true, albumButton: true,
  });
  assert.deepEqual(detailed.timestamps, { start: SEC - 60, end: SEC + 180 });
  assert.deepEqual(detailed, buildYoutube(SAMPLE, NOW), "omitting options is still byte-identical");
});

test("youtube display options: each button switch leaves exactly the other button", () => {
  const both = buildYoutube(SAMPLE, NOW, { listenButton: true, albumButton: true });
  assert.deepEqual(both.buttons, [
    { label: "Listen on YouTube Music", url: "https://music.youtube.com/watch?v=abc12345678" },
    { label: "View album", url: "https://music.youtube.com/browse/MPREabc" },
  ]);
  assert.deepEqual(buildYoutube(SAMPLE, NOW, { listenButton: true, albumButton: false }).buttons, [both.buttons[0]]);
  assert.deepEqual(buildYoutube(SAMPLE, NOW, { listenButton: false, albumButton: true }).buttons, [both.buttons[1]]);
  const none = buildYoutube(SAMPLE, NOW, { listenButton: false, albumButton: false });
  assert.equal("buttons" in none, false, "no empty buttons array on the wire");
});

test("youtube minimal builder stamps only the supplied anchor, never a rebuilt one", () => {
  const options = { clock: CLOCK_MINIMAL, listenButton: true, albumButton: true, start: SEC };
  const looped = buildYoutube({ ...SAMPLE, position: 0, at: NOW + 3_600_000 }, NOW + 3_600_000, options);
  assert.deepEqual(looped.timestamps, { start: SEC }, "the builder uses the anchor it was handed");
  const newIdentity = buildYoutube({
    ...SAMPLE, mediaId: "bbbbbbbbbbb", position: 0, at: NOW + 2_000,
  }, NOW + 2_000, options);
  assert.deepEqual(newIdentity.timestamps, { start: SEC }, "identity is the worker's session, not a builder field");
  const noAnchor = buildYoutube(SAMPLE, NOW, { clock: CLOCK_MINIMAL });
  assert.equal("timestamps" in noAnchor, false);
  const paused = buildYoutube({ ...SAMPLE, paused: true }, NOW, options);
  assert.equal("timestamps" in paused, false, "paused tabs get no timer in either mode");
});

// Mutation: let a minimal session's remembered start leak into detailed mode.
test("youtube detailed: fixed fixture is byte-identical with and without a minimal session", () => {
  const detailed = {
    name: "YouTube Music",
    type: 2,
    details: "Song",
    state: "Artist",
    status_display_type: 1,
    buttons: [
      { label: "Listen on YouTube Music", url: "https://music.youtube.com/watch?v=abc12345678" },
      { label: "View album", url: "https://music.youtube.com/browse/MPREabc" },
    ],
    timestamps: { start: SEC - 60, end: SEC + 180 },
  };
  assert.deepEqual(buildYoutube(SAMPLE, NOW), detailed);
  assert.deepEqual(buildYoutube(SAMPLE, NOW, {
    clock: CLOCK_DETAILED, listenButton: true, albumButton: true,
  }), detailed, "an explicit detailed record is byte-identical");
  assert.deepEqual(buildYoutube(SAMPLE, NOW, {
    clock: CLOCK_DETAILED, listenButton: true, albumButton: true, start: SEC,
  }), detailed, "a remembered minimal start cannot leak into the detailed pair");
});

// Mutation: emit a small_image with an invented key, or fill a missing field
// with 0 or an empty string instead of omitting it.
test("crunchy activity: artwork tooltip names the series, missing fields are omitted", () => {
  const full = buildCrunchy({
    series: "Series", episodeTitle: "Beerus", seasonNumber: 1, episodeNumber: 8,
    artworkUrl: "https://img.crunchyroll.com/art.jpg",
    paused: false, duration: 240, position: 60,
  }, NOW);
  assert.deepEqual(full.assets, {
    large_image: "https://img.crunchyroll.com/art.jpg",
    large_text: "Series · S1",
  });
  assert.equal("small_image" in full.assets, false, "no invented upload key");

  const bare = buildCrunchy({ series: "Series" }, NOW);
  assert.equal(bare.details, "Series");
  assert.equal("state" in bare, false, "no badge or episode title means no state line");
  assert.equal("assets" in bare, false, "no artwork means no assets");
  assert.equal("buttons" in bare, false, "no urls means no buttons");
  assert.equal("timestamps" in bare, false, "no finite position/duration means no timer");
});

test("youtube long tracks over 30 minutes publish elapsed time with no end", () => {
  const activity = buildYoutube({
    title: "Song",
    channel: "Artist",
    paused: false,
    duration: 1801,
    position: 900,
    at: NOW,
  }, NOW);
  assert.deepEqual(activity.timestamps, { start: SEC - 900 });
  assert.equal("end" in activity.timestamps, false);
});

test("youtube a slowed track re-anchors elapsed on the player event instant", () => {
  const eventAt = NOW + 800;
  const bias = 375;
  const activity = buildYoutube({
    title: "Song",
    channel: "Artist",
    paused: false,
    duration: 207,
    position: 10,
    playbackRate: 0.7,
    at: eventAt + bias,
  }, eventAt + bias, { clock: CLOCK_DETAILED });
  assert.equal(Math.floor(eventAt / 1000) - activity.timestamps.start, 10);
  assert.equal(activity.timestamps.end - activity.timestamps.start, 295, "207 s at 0.7x lasts 295 wall seconds");
});

// Mutation: gate the pair against the biased now instead of the stripped anchor.
test("youtube a slow rate near the end keeps its pair past the biased whole second", () => {
  const eventAt = NOW + 800;
  const biasedNow = eventAt + 500; // 0.6x uses the worker's +500 ms bias.
  const activity = buildYoutube({
    title: "Song",
    channel: "Artist",
    paused: false,
    duration: 207,
    position: 206.7,
    playbackRate: 0.6,
    at: biasedNow,
  }, biasedNow, { clock: CLOCK_DETAILED });
  assert.ok(activity.timestamps, "the pair survives the biased second boundary");
  assert.equal(activity.timestamps.start, SEC - 206, "elapsed is still the player event's");
});
