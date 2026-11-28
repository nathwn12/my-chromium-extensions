import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  makePage,
  musicPage,
  audio,
  node,
  jsonLd,
  meta,
  video
} from "./helpers/fake-page.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "..", "extract-youtube.js"), "utf8");

/** extract-youtube.js is a classic content script; evaluate it and grab its exports. */
function loadExtractor() {
  const context = createContext({});
  runInContext(source, context, { filename: "extract-youtube.js" });
  return context.YoutubeExtract;
}

const api = loadExtractor();

/** The extractor runs in a vm realm; round-trip proves the payload is serializable. */
function read(doc, nav, loc) {
  return JSON.parse(JSON.stringify(api.read(doc, nav, loc)));
}

const MUSIC_WATCH = "https://music.youtube.com/watch?v=aqz-KE-bpKQ";

function musicWatch({ href = MUSIC_WATCH, ...rest } = {}) {
  return musicPage({
    href,
    title: "Never Gonna Give You Up",
    byline: [node("a", { attrs: { href: "channel/UCrickastley" }, text: "Rick Astley" })],
    ...rest
  });
}

test("sourceForLocation maps only the https YouTube Music host", () => {
  const cases = [
    ["https://music.youtube.com/watch?v=aqz-KE-bpKQ", "youtube-music"],
    ["https://music.youtube.com/", "youtube-music"],
    ["https://www.youtube.com/watch?v=aqz-KE-bpKQ", null],
    ["https://youtube.com/watch?v=aqz-KE-bpKQ", null],
    ["https://m.youtube.com/watch?v=aqz-KE-bpKQ", null],
    ["http://music.youtube.com/watch?v=aqz-KE-bpKQ", null],
    ["https://youtu.be/aqz-KE-bpKQ", null],
    ["https://music.youtube.com.evil.test/watch?v=aqz-KE-bpKQ", null],
    ["https://example.com/watch?v=aqz-KE-bpKQ", null],
    ["not a url", null],
    ["", null]
  ];
  for (const [href, expected] of cases) {
    assert.equal(api.sourceForLocation({ href }), expected, href);
  }
  assert.equal(api.sourceForLocation(null), null);
  assert.equal(api.sourceForLocation(undefined), null);
  assert.equal(api.sourceForLocation({}), null);
});

test("read returns null off YouTube and off a watch page", () => {
  assert.equal(read(makePage({ href: "https://example.com/watch?v=aqz-KE-bpKQ" }).doc, null, {
    href: "https://example.com/watch?v=aqz-KE-bpKQ"
  }), null);
  assert.equal(
    read(makePage({ href: "https://www.youtube.com/" }).doc, null, {
      href: "https://www.youtube.com/"
    }),
    null
  );
  assert.equal(
    read(makePage({ href: "https://music.youtube.com/explore" }).doc, null, {
      href: "https://music.youtube.com/explore"
    }),
    null
  );
  assert.equal(read(null, null, null), null);
});

test("a Music watch page yields the whole state", () => {
  const page = musicWatch({
    artwork: "https://lh3.googleusercontent.com/cover=w544-h544",
    children: [
      video({ currentTime: 42.5, duration: 213.4, paused: false, playbackRate: 1.25 })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.deepEqual(Object.keys(state).sort(), [
    "album",
    "albumUrl",
    "artistUrl",
    "artworkUrl",
    "channel",
    "duration",
    "mediaId",
    "pageUrl",
    "paused",
    "playbackRate",
    "position",
    "title",
    "trackUrl",
    "views",
    "visible"
  ]);
  assert.equal(state.title, "Never Gonna Give You Up");
  assert.equal(state.channel, "Rick Astley");
  assert.equal(state.album, null);
  assert.equal(state.artworkUrl, "https://lh3.googleusercontent.com/cover=w544-h544");
  assert.equal(state.pageUrl, MUSIC_WATCH);
  assert.equal(state.mediaId, "aqz-KE-bpKQ");
  assert.equal(state.duration, 213.4);
  assert.equal(state.position, 42.5);
  assert.equal(state.paused, false);
  assert.equal(state.playbackRate, 1.25);
  assert.equal(state.visible, true);
});

test("media ids parse from music watch urls and stay null on Home", () => {
  const page = musicWatch({ children: [video({ duration: 10 })] });
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.mediaId, "aqz-KE-bpKQ");
  assert.equal(state.pageUrl, MUSIC_WATCH);

  const timed = musicWatch({
    href: `${MUSIC_WATCH}&t=42s`,
    children: [video({ duration: 10 })]
  });
  assert.equal(read(timed.doc, timed.navigator, timed.location).pageUrl, `${MUSIC_WATCH}&t=42s`);

  const home = musicPage({
    href: "https://music.youtube.com/",
    title: "PIXELATED KISSES",
    byline: [node("a", { text: "Joji" })],
    children: [video({ duration: 111 })]
  });
  assert.equal(read(home.doc, home.navigator, home.location).mediaId, null);
});

test("a music page without media is paused with null playback numbers", () => {
  const page = musicWatch();
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.title, "Never Gonna Give You Up");
  assert.equal(state.paused, true);
  assert.equal(state.duration, null);
  assert.equal(state.position, null);
  assert.equal(state.playbackRate, null);
});

test("position is clamped to duration and NaN is null", () => {
  const clamped = musicWatch({
    children: [video({ currentTime: 150, duration: 100, paused: false })]
  });
  assert.equal(read(clamped.doc, clamped.navigator, clamped.location).position, 100);

  const broken = musicWatch({
    children: [video({ currentTime: Number.NaN, duration: Number.NaN, paused: false })]
  });
  const state = read(broken.doc, broken.navigator, broken.location);
  assert.equal(state.position, null);
  assert.equal(state.duration, null);
  assert.equal(state.playbackRate, 1);
});

test("audio playback extraction preserves its real position and duration for timestamps", () => {
  const page = musicWatch({
    children: [audio({ currentTime: 42.9, duration: 184.2, paused: false, playbackRate: 1 })]
  });
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.position, 42.9);
  assert.equal(state.duration, 184.2);
  assert.equal(state.paused, false);
});

test("visible mirrors document.visibilityState exactly", () => {
  const hidden = musicWatch();
  hidden.setVisibility("hidden");
  assert.equal(read(hidden.doc, hidden.navigator, hidden.location).visible, false);

  hidden.doc.visibilityState = undefined;
  assert.equal(read(hidden.doc, hidden.navigator, hidden.location).visible, false);
});

test("Music artwork keeps the player-bar https image and drops the rest", () => {
  const insecured = musicWatch({ artwork: "http://lh3.googleusercontent.com/cover=w544-h544" });
  const insecure = read(insecured.doc, insecured.navigator, insecured.location);
  assert.equal(insecure.artworkUrl, null);

  const plain = musicWatch({ artwork: "https://lh3.googleusercontent.com/cover=w544-h544" });
  assert.equal(
    read(plain.doc, plain.navigator, plain.location).artworkUrl,
    "https://lh3.googleusercontent.com/cover=w544-h544"
  );
});

test("mediaSession fills title and channel when the DOM is bare", () => {
  const page = makePage({
    href: MUSIC_WATCH,
    mediaSession: {
      title: "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
      artist: "Blender",
      album: null,
      artwork: [{ src: "https://lh3.googleusercontent.com/cover=w544-h544", sizes: "544x544" }]
    },
    children: [video({ duration: 634.601 })]
  });
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.title, "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film");
  assert.equal(state.channel, "Blender");
  assert.equal(state.album, null);
  assert.equal(state.artworkUrl, "https://lh3.googleusercontent.com/cover=w544-h544");
  assert.equal(state.duration, 634.601);
});

test("YouTube Music reads song, artist and album from the player bar", () => {
  const page = musicPage({
    title: "Song Name",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Artist Name" }),
      " • ",
      node("a", { attrs: { href: "browse/MPREb1" }, text: "Album Name" }),
      " • 2020"
    ],
    artwork: "https://lh3.googleusercontent.com/cover=w544-h544"
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(api.sourceForLocation(page.location), "youtube-music");
  assert.equal(state.title, "Song Name");
  assert.equal(state.channel, "Artist Name");
  assert.equal(state.album, "Album Name");
  assert.equal(state.artworkUrl, "https://lh3.googleusercontent.com/cover=w544-h544");
  assert.equal(state.mediaId, "aqz-KE-bpKQ");
  assert.equal(state.pageUrl, "https://music.youtube.com/watch?v=aqz-KE-bpKQ");
});

test("YouTube Music prefers mediaSession metadata and drops a lone artist byline", () => {
  const page = musicPage({
    title: "DOM Title",
    byline: [node("a", { text: "DOM Artist" })]
  });
  page.navigator.mediaSession = {
    metadata: {
      title: "Session Title",
      artist: "Session Artist",
      album: "Session Album",
      artwork: [
        { src: "https://lh3.googleusercontent.com/small=w60", sizes: "60x60" },
        { src: "https://lh3.googleusercontent.com/large=w544", sizes: "544x544" }
      ]
    }
  };
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.title, "Session Title");
  assert.equal(state.channel, "Session Artist");
  assert.equal(state.album, "Session Album");
  assert.equal(state.artworkUrl, "https://lh3.googleusercontent.com/large=w544");

  const lone = musicPage({ title: "Song", byline: [node("a", { text: "Artist" })] });
  assert.equal(read(lone.doc, lone.navigator, lone.location).album, null);
});

test("YouTube Music on Home reports the persistent player without a media id", () => {
  const page = musicPage({
    href: "https://music.youtube.com/",
    title: "PIXELATED KISSES",
    byline: [
      node("a", { attrs: { href: "channel/UCjoji" }, text: "Joji" }),
      " • ",
      node("a", { attrs: { href: "browse/MPREb2" }, text: "PIXELATED KISSES" }),
      " • 2025"
    ],
    artwork: "https://lh3.googleusercontent.com/cover=w544-h544",
    children: [video({ currentTime: 3, duration: 111, paused: false })]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.ok(state, "a Home page whose player bar is playing must not be null");
  assert.equal(state.title, "PIXELATED KISSES");
  assert.equal(state.channel, "Joji");
  assert.equal(state.album, "PIXELATED KISSES");
  assert.equal(state.mediaId, null);
  assert.equal(state.pageUrl, "https://music.youtube.com/");
  assert.equal(state.paused, false);
  assert.equal(state.duration, 111);
});

test("JSON-LD is the fallback for title, channel, artwork and duration", () => {
  const page = musicWatch({
    title: null,
    byline: null,
    children: [
      video({ duration: 0 }),
      jsonLd({
        "@context": "https://schema.org",
        "@type": "MusicRecording",
        name: "LD Title",
        author: { "@type": "Person", name: "LD Channel" },
        thumbnailUrl: ["http://bad.example/x.jpg", "https://lh3.googleusercontent.com/cover=w300-h300"],
        duration: "PT3M33S"
      })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.title, "LD Title");
  assert.equal(state.channel, "LD Channel");
  assert.equal(state.artworkUrl, "https://lh3.googleusercontent.com/cover=w300-h300");
  assert.equal(state.duration, 213);
});

test("text is stripped, collapsed, de-noised and capped at 256", () => {
  const noisy = musicWatch({
    title: "\u200B  Never \n Gonna\u202E   Give  You Up  ",
    byline: [node("a", { attrs: { href: "channel/UCrickastley" }, text: "\uFEFF Rick   Astley " })],
    artwork: null
  });
  const state = read(noisy.doc, noisy.navigator, noisy.location);
  assert.equal(state.title, "Never Gonna Give You Up");
  assert.equal(state.channel, "Rick Astley");

  const long = musicWatch({ title: "x".repeat(300) });
  assert.equal(read(long.doc, long.navigator, long.location).title.length, 256);

  const suffixed = makePage({
    href: MUSIC_WATCH,
    title: "Some Song - YouTube Music",
    children: [video({ duration: 1 })]
  });
  assert.equal(read(suffixed.doc, suffixed.navigator, suffixed.location).title, "Some Song");
});

test("trackUrl is rebuilt from the player-bar title link, not the address bar", () => {
  const page = musicPage({
    href: "https://music.youtube.com/",
    title: node("a", { attrs: { href: "watch?v=dQw4w9WgXcQ" }, text: "Never Gonna Give You Up" }),
    byline: [node("a", { attrs: { href: "channel/UCabc" }, text: "Rick Astley" })]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.trackUrl, "https://music.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(state.mediaId, null);
  assert.equal(state.pageUrl, "https://music.youtube.com/");
});

test("trackUrl falls back through the ytp title link, canonical link and location", () => {
  const viaYtp = musicPage({
    href: "https://music.youtube.com/",
    title: "Song",
    children: [
      node("a", {
        attrs: { class: "ytp-title-link", href: "https://music.youtube.com/watch?v=aaaaaaaaaaa" },
        text: "Song"
      })
    ]
  });
  assert.equal(
    read(viaYtp.doc, viaYtp.navigator, viaYtp.location).trackUrl,
    "https://music.youtube.com/watch?v=aaaaaaaaaaa"
  );

  const viaCanonical = musicPage({
    href: "https://music.youtube.com/",
    title: "Song",
    children: [
      node("link", {
        attrs: { rel: "canonical", href: "https://music.youtube.com/watch?v=bbbbbbbbbbb" }
      })
    ]
  });
  assert.equal(
    read(viaCanonical.doc, viaCanonical.navigator, viaCanonical.location).trackUrl,
    "https://music.youtube.com/watch?v=bbbbbbbbbbb"
  );

  const viaLocation = musicPage({
    href: "https://music.youtube.com/watch?v=ccccccccccc",
    title: "Song"
  });
  assert.equal(
    read(viaLocation.doc, viaLocation.navigator, viaLocation.location).trackUrl,
    "https://music.youtube.com/watch?v=ccccccccccc"
  );
});

test("artist and album links resolve relative byline anchors against the page", () => {
  const page = musicPage({
    href: "https://music.youtube.com/",
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Artist" }),
      " • ",
      node("a", { attrs: { href: "browse/MPREb123" }, text: "Album" })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.trackUrl, null);
  assert.equal(state.artistUrl, "https://music.youtube.com/channel/UCabc");
  assert.equal(state.albumUrl, "https://music.youtube.com/browse/MPREb123");
  assert.equal(state.channel, "Artist");
  assert.equal(state.album, "Album");
});

test("state.channel joins artist anchors with '; ' and never splits one name", () => {
  const two = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCa" }, text: "A" }),
      " • ",
      node("a", { attrs: { href: "channel/UCb" }, text: "B" })
    ]
  });
  const twoState = read(two.doc, two.navigator, two.location);
  assert.equal(twoState.channel, "A; B");
  assert.equal(twoState.artistUrl, "https://music.youtube.com/channel/UCa");

  const one = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [node("a", { attrs: { href: "channel/UCtyler" }, text: "Tyler, The Creator" })]
  });
  assert.equal(read(one.doc, one.navigator, one.location).channel, "Tyler, The Creator");
});

test("a byline without anchors yields no links and no crash", () => {
  const page = musicPage({
    href: "https://music.youtube.com/",
    title: "Song",
    byline: "Some Artist • Some Album"
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.ok(state, "the player bar itself is enough to report a state");
  assert.equal(state.trackUrl, null);
  assert.equal(state.artistUrl, null);
  assert.equal(state.albumUrl, null);
  assert.equal(state.channel, null);
  assert.equal(state.album, null);
  assert.equal(state.views, null);
});

test("a byline view count is a view count, never an album", () => {
  const page = musicPage({
    href: "https://music.youtube.com/",
    title: "Song",
    byline: "Dan • 1.5M views"
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.views, "1.5M views");
  assert.equal(state.album, null);
  assert.equal(state.channel, null);
});

test("an album anchor and a view count coexist in one byline", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Dan" }),
      " • ",
      node("a", { attrs: { href: "browse/MPREb123" }, text: "Some Album" }),
      " • 1.5M views"
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.channel, "Dan");
  assert.equal(state.album, "Some Album");
  assert.equal(state.views, "1.5M views");
  assert.equal(state.albumUrl, "https://music.youtube.com/browse/MPREb123");
});

test("a year in the byline is neither an album nor a view count", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Dan" }),
      " • ",
      node("a", { attrs: { href: "browse/MPREb123" }, text: "Some Album" }),
      " • 2024"
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.views, null);
  assert.equal(state.album, "Some Album");
});

test("a view count parses only as a whole count-then-views segment", () => {
  const counted = ["1,234 views", "812 views", "1.5K views", "2B Views"];
  for (const text of counted) {
    const page = musicPage({ href: MUSIC_WATCH, title: "Song", byline: `Dan • ${text}` });
    assert.equal(read(page.doc, page.navigator, page.location).views, text, text);
  }

  const notCounted = ["views 1.5M", "1.5M", "2024", "views", "1.5M viewers"];
  for (const text of notCounted) {
    const page = musicPage({ href: MUSIC_WATCH, title: "Song", byline: `Dan • ${text}` });
    assert.equal(read(page.doc, page.navigator, page.location).views, null, text);
  }
});

test("a view count is never promoted to an artist", () => {
  const page = musicPage({ href: MUSIC_WATCH, title: "Song", byline: "1.5M views" });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.views, "1.5M views");
  assert.equal(state.channel, null);
});

test("an anchorless byline never becomes the artist, localized counts included", () => {
  const localized = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: "1,5 M vues"
  });
  const localizedState = read(localized.doc, localized.navigator, localized.location);
  assert.equal(localizedState.channel, null);
  assert.equal(localizedState.views, null);
  assert.equal(localizedState.artistUrl, null);

  const named = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: "50 Cent • Album • 2024"
  });
  const namedState = read(named.doc, named.navigator, named.location);
  assert.equal(namedState.channel, null);
  assert.equal(namedState.album, null);
});

test("a real name survives through MediaSession or an artist anchor", () => {
  const session = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: "50 Cent • Album • 2024"
  });
  session.navigator.mediaSession = { metadata: { artist: "50 Cent" } };
  assert.equal(read(session.doc, session.navigator, session.location).channel, "50 Cent");

  const anchored = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UC50cent" }, text: "50 Cent" }),
      " • Album • 2024"
    ]
  });
  const anchoredState = read(anchored.doc, anchored.navigator, anchored.location);
  assert.equal(anchoredState.channel, "50 Cent");
  assert.equal(anchoredState.artistUrl, "https://music.youtube.com/channel/UC50cent");
});

test("MediaSession album wins with no album anchor and no segment becomes one", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: "Dan • Some Album"
  });
  page.navigator.mediaSession = { metadata: { album: "Session Album" } };
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.album, "Session Album");
  assert.equal(state.views, null);

  const bare = musicPage({ href: MUSIC_WATCH, title: "Song", byline: "Dan • Some Album" });
  assert.equal(read(bare.doc, bare.navigator, bare.location).album, null);
});

test("links that leave music.youtube.com are rejected", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "https://www.youtube.com/channel/UCx" }, text: "Elsewhere" })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.artistUrl, null);
  assert.equal(state.albumUrl, null);
});

test("a playlist browse id is never an album link", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Artist" }),
      " • ",
      node("a", { attrs: { href: "browse/VLplaylist" }, text: "A Playlist" })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.albumUrl, null);
  assert.equal(state.artistUrl, "https://music.youtube.com/channel/UCabc");
});

test("an album link is the path, never a query string that mentions one", () => {
  const playlist = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Artist" }),
      " • ",
      node("a", {
        attrs: { href: "https://music.youtube.com/browse/VLPL123?ref=browse/MPRE" },
        text: "A Playlist"
      })
    ]
  });
  assert.equal(read(playlist.doc, playlist.navigator, playlist.location).albumUrl, null);

  const watch = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", { attrs: { href: "channel/UCabc" }, text: "Artist" }),
      " • ",
      node("a", {
        attrs: { href: "https://music.youtube.com/watch?v=abc12345678&list=MPREb_x" },
        text: "A Playlist"
      })
    ]
  });
  assert.equal(read(watch.doc, watch.navigator, watch.location).albumUrl, null);
});

test("a query containing /browse/MPRE or /channel/ is not a link", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", {
        attrs: { href: "https://music.youtube.com/playlist?list=PL123&next=/browse/MPREb_x" },
        text: "A Playlist"
      }),
      " • ",
      node("a", {
        attrs: { href: "https://music.youtube.com/watch?v=abc12345678&next=/channel/UCy" },
        text: "Nowhere"
      })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.albumUrl, null);
  assert.equal(state.artistUrl, null);
});

test("a channel path stays an artist even when its query names another channel", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [
      node("a", {
        attrs: { href: "https://music.youtube.com/channel/UCx?next=/channel/UCy" },
        text: "Artist"
      })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.artistUrl, "https://music.youtube.com/channel/UCx?next=/channel/UCy");
});

test("the complex-string fallback ignores a query that mentions an album path", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [node("a", { attrs: { href: "channel/UCabc" }, text: "Artist" })],
    children: [
      node("div", {
        attrs: { class: "complex-string ytmusic-player-bar" },
        children: [
          node("a", {
            attrs: { href: "watch?v=abc12345678&next=/browse/MPREb_x" },
            text: "Not an album"
          })
        ]
      })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.albumUrl, null);
});

test("the complex-string album fallback keeps the last album anchor", () => {
  const page = musicPage({
    href: MUSIC_WATCH,
    title: "Song",
    byline: [node("a", { attrs: { href: "channel/UCabc" }, text: "Artist" })],
    children: [
      node("div", {
        attrs: { class: "complex-string ytmusic-player-bar" },
        children: [
          node("a", { attrs: { href: "browse/MPREfirst" }, text: "First" }),
          node("a", { attrs: { href: "browse/VLplaylist" }, text: "Playlist" }),
          node("a", { attrs: { href: "browse/MPRElast" }, text: "Last" })
        ]
      })
    ]
  });
  const state = read(page.doc, page.navigator, page.location);

  assert.equal(state.albumUrl, "https://music.youtube.com/browse/MPRElast");
  assert.equal(state.album, "Last");
});

function clockHandoff(time, duration) {
  const page = musicPage({
    href: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
    title: "Second Song",
    byline: [node("a", { attrs: { href: "channel/UCsecond" }, text: "Second Artist" })],
    time,
    mediaSession: { title: "Second Song", artist: "Second Artist" },
    children: [audio({ currentTime: 47, duration, paused: false, playbackRate: 1 })]
  });
  page.navigator.mediaSession.playbackState = "playing";
  return read(page.doc, page.navigator, page.location);
}

test("a bar clock ahead of stale media withholds timing", () => {
  const state = clockHandoff("0:47 / 2:09", 366);
  const detail = `title=${state.title} elapsed=${state.position} duration=${state.duration}`;
  assert.equal(state.title, "Second Song", detail);
  assert.equal(state.duration, null, `new clock, stale media: ${detail}`);
  assert.equal(state.position, null, detail);
});

test("a stale bar clock with media already current withholds timing", () => {
  const state = clockHandoff("0:47 / 6:06", 129);
  const detail = `title=${state.title} elapsed=${state.position} duration=${state.duration}`;
  assert.equal(state.title, "Second Song", detail);
  assert.equal(state.duration, null, `stale clock, media already current: ${detail}`);
  assert.equal(state.position, null, detail);
});

test("agreeing bar clock and media report the current duration", () => {
  const state = clockHandoff("0:47 / 2:09", 129);
  const detail = `title=${state.title} elapsed=${state.position} duration=${state.duration}`;
  assert.equal(state.duration, 129, `both sources agree: ${detail}`);
  assert.equal(state.position, 47, detail);
});

test("a renamed player-bar clock class still rejects stale media timing", () => {
  const page = musicPage({
    href: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
    title: "Second Song",
    byline: [node("a", { attrs: { href: "channel/UCsecond" }, text: "Second Artist" })],
    mediaSession: { title: "Second Song" },
    children: [audio({ currentTime: 47, duration: 366, paused: false, playbackRate: 1 })]
  });
  page.navigator.mediaSession.playbackState = "playing";
  page.doc.querySelector("ytmusic-player-bar").append(
    node("span", { attrs: { class: "renamed-clock" }, text: "0:47 / 2:09" })
  );

  const state = read(page.doc, page.navigator, page.location);
  assert.equal(
    state.duration,
    null,
    `renamed clock still detected, so disagreement withholds: title=${state.title} elapsed=${state.position} duration=${state.duration}`
  );
});

test("two disagreeing player-bar clocks withhold timing instead of trusting the element", () => {
  const page = musicPage({
    href: "https://music.youtube.com/watch?v=bbbbbbbbbbb",
    title: "Second Song",
    byline: [node("a", { attrs: { href: "channel/UCsecond" }, text: "Second Artist" })],
    mediaSession: { title: "Second Song" },
    children: [audio({ currentTime: 47, duration: 366, paused: false, playbackRate: 1 })]
  });
  page.navigator.mediaSession.playbackState = "playing";
  const bar = page.doc.querySelector("ytmusic-player-bar");
  bar.append(node("span", { attrs: { class: "time" }, text: "0:48 / 2:09" }));
  bar.append(node("span", { attrs: { class: "time-info" }, text: "0:47 / 6:06" }));

  const state = read(page.doc, page.navigator, page.location);
  const detail = `title=${state.title} elapsed=${state.position} duration=${state.duration} paused=${state.paused}`;
  assert.equal(state.duration, null, `a clock conflict is not a missing clock: ${detail}`);
  assert.equal(state.position, null, detail);
  assert.equal(state.paused, false, `playing metadata survives the withheld timing: ${detail}`);
});

test("a trusted paused media element outranks a stale MediaSession playing state", () => {
  const page = musicPage({
    title: "Current Song",
    byline: [node("a", { attrs: { href: "channel/UCcurrent" }, text: "Current Artist" })],
    mediaSession: { title: "Current Song" },
    children: [audio({ currentTime: 47, duration: 200, paused: true, playbackRate: 1 })]
  });
  page.navigator.mediaSession.playbackState = "playing";

  const state = read(page.doc, page.navigator, page.location);
  assert.equal(
    state.paused,
    true,
    `trusted element pause wins: title=${state.title} elapsed=${state.position} duration=${state.duration} paused=${state.paused}`
  );
});

test("selected media source is exposed locally and never enters the RPC state", () => {
  const page = musicPage({
    title: "Current Song",
    byline: [node("a", { attrs: { href: "channel/UCcurrent" }, text: "Current Artist" })],
    children: [audio({ currentTime: 47, duration: 200, paused: false, currentSrc: "https://media.example/a" })]
  });

  const state = read(page.doc, page.navigator, page.location);
  assert.equal(typeof api.mediaSourceOf, "function", "local evidence getter exists");
  assert.equal(api.mediaSourceOf(), "https://media.example/a");
  assert.equal(Object.keys(state).indexOf("mediaSource"), -1, "no extra field on the wire");
});

test("an ambiguous handoff publishes playing metadata without timestamps", () => {
  const page = musicPage({
    title: "Second Song",
    byline: [node("a", { attrs: { href: "channel/UCsecond" }, text: "Second Artist" })],
    mediaSession: { title: "Second Song", artist: "Second Artist" },
    children: [audio({ currentTime: 0, duration: 0, paused: true })]
  });
  page.navigator.mediaSession.playbackState = "playing";

  const state = read(page.doc, page.navigator, page.location);
  const detail = `title=${state.title} track=${state.trackUrl} elapsed=${state.position} duration=${state.duration} paused=${state.paused}`;
  assert.equal(state.title, "Second Song", detail);
  assert.equal(state.paused, false, `playing metadata from MediaSession: ${detail}`);
  assert.equal(state.duration, null, `no borrowed duration when timing is ambiguous: ${detail}`);
  assert.equal(state.position, null, detail);
});

test("two media playing the same instant with no bar clock still stamp timing", () => {
  const page = musicPage({
    title: "Current Song",
    byline: [node("a", { attrs: { href: "channel/UCcurrent" }, text: "Current Artist" })],
    children: [
      audio({ currentTime: 10, duration: 200, paused: false, playbackRate: 1 }),
      audio({ currentTime: 10, duration: 200, paused: false, playbackRate: 1 })
    ]
  });

  const state = read(page.doc, page.navigator, page.location);
  assert.equal(state.duration, 200, `elapsed=${state.position} duration=${state.duration}`);
  assert.equal(state.position, 10);
});

test("two equally long playing media with no bar clock withhold timing instead of picking DOM order", () => {
  const page = musicPage({
    title: "Current Song",
    byline: [node("a", { attrs: { href: "channel/UCcurrent" }, text: "Current Artist" })],
    children: [
      audio({ currentTime: 10, duration: 200, paused: false, playbackRate: 1 }),
      audio({ currentTime: 90, duration: 200, paused: false, playbackRate: 1 })
    ]
  });

  const state = read(page.doc, page.navigator, page.location);
  assert.equal(
    state.duration,
    null,
    `title=${state.title} track=${state.trackUrl} elapsed=${state.position} duration=${state.duration}`
  );
  assert.equal(state.position, null);
});

test("read never throws, whatever the page hands it", () => {
  const hostile = {
    get title() {
      throw new Error("title");
    },
    get location() {
      throw new Error("location");
    },
    get visibilityState() {
      throw new Error("visibility");
    },
    querySelector() {
      throw new Error("querySelector");
    },
    querySelectorAll() {
      throw new Error("querySelectorAll");
    },
    get documentElement() {
      throw new Error("documentElement");
    }
  };
  const hostileNav = {
    get mediaSession() {
      throw new Error("mediaSession");
    }
  };

  let state;
  assert.doesNotThrow(() => {
    state = api.read(hostile, hostileNav, { href: MUSIC_WATCH });
  });
  assert.equal(state, null);
});
