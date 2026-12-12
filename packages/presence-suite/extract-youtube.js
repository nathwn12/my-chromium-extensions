/**
 * youtube-music-presence — YouTube Music extraction.
 *
 * Loaded by the manifest as a *classic* content script (Chrome cannot load
 * content scripts as ES modules), so it exposes `globalThis.YoutubeExtract`.
 * `content.js` consumes it; the test suite evaluates this file in a `vm`
 * sandbox with a fake document/navigator, so every DOM touch stays behind the
 * injected `doc` / `nav` / `loc` arguments.
 *
 * Rule of this file: never throw. Every field is nullable; a malformed page
 * yields nulls, never an exception. The player progress bar (`#progress-bar`
 * aria values, then the mini-player slider) is authoritative for position and
 * duration when present; otherwise the media element and clock pair supplies
 * them. The element supplies `playbackRate` even when the bar supplies the
 * position.
 *
 * MediaSession values are trusted as-is: when the page publishes a title,
 * artist or album there, it is taken verbatim and only trimmed/collapsed like
 * every other string. The player-bar DOM outranks it for the artist and the
 * album because those come with the anchor the button opens.
 *
 * An artist is structural, never textual: only a `/channel/` anchor,
 * MediaSession's `artist`, or JSON-LD's `author` may name one. A byline
 * segment is never promoted to artist, so a localized count such as
 * `1,5 M vues` can never become one; a real name such as `50 Cent` is not
 * special-cased either — it survives only through one of those three sources.
 */
(function (root) {
  "use strict";

  /** Every tunable selector, regex and cap lives here. */
  /** The selected media element's source, kept local to this content script. */
  let chosenSource = null;
  /** Whether the last read's title came only from document.title. */
  let titleFallback = false;
  /** Whether that element's playhead agreed with the displayed clock. */
  let chosenClockAgrees = false;

  const RULES = {
    maxChars: 256,
    maxUrlChars: 1024,

    hosts: {
      "youtube-music": ["music.youtube.com"]
    },

    eligibility: {
      requiresMediaId: []
    },

    noise: {
      suffixes: [" - YouTube Music", " - YouTube", " | YouTube"],
      /** A document title that only names the site is a browse page, not a track. */
      siteTitles: ["youtube music", "youtube"]
    },

    /** Two clocks this close together describe the same track. */
    timing: {
      toleranceSeconds: 1
    },

    views: {
      segment: /^\d[\d.,]*\s*[KMB]?\s*views?$/i
    },

    dom: {
      video: ["#movie_player video.html5-main-video", "video.html5-main-video", "video", "audio"],
      title: [
        "h1.ytd-watch-metadata yt-formatted-string",
        "h1.title yt-formatted-string",
        "h1 yt-formatted-string",
        "h1"
      ],
      channel: ["#owner #channel-name a", "ytd-channel-name a", "#channel-name a"],
      ogImage: 'meta[property="og:image"]',
      ogTitle: 'meta[property="og:title"]',
      musicTitle: "ytmusic-player-bar .title",
      musicByline: "ytmusic-player-bar .byline",
      musicTitleLink: ["ytmusic-player-bar .title a", ".middle-controls .title a"],
      musicBylineLinks: [".byline.ytmusic-player-bar a", "ytmusic-player-bar .subtitle a"],
      musicAlbumLink: [".complex-string.ytmusic-player-bar a"],
      musicTime: ["ytmusic-player-bar .time", "ytmusic-player-bar .time-info"],
      musicTimeScan: "ytmusic-player-bar *",
      trackIdFallbacks: ['a.ytp-title-link', 'link[rel="canonical"]'],
      musicArtwork: "ytmusic-player-bar img, ytmusic-player-bar img.image, #song-image img",
      jsonLd: 'script[type="application/ld+json"]'
    },

    jsonLd: {
      types: ["videoobject", "musicrecording"]
    }
  };


  function stripInvisible(value) {
    return String(value).replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u061C\u180E]/g, "");
  }

  function clean(value) {
    if (typeof value !== "string") return null;
    const text = stripInvisible(value).replace(/\s+/g, " ").trim();
    if (!text) return null;
    return text.length > RULES.maxChars ? text.slice(0, RULES.maxChars) : text;
  }

  /** document.title keeps the site suffix; the media title never does. */
  function cleanDocumentTitle(value) {
    let text = clean(value);
    if (!text) return null;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < RULES.noise.suffixes.length; i += 1) {
        const suffix = RULES.noise.suffixes[i];
        if (text.length > suffix.length && text.slice(-suffix.length).toLowerCase() === suffix.toLowerCase()) {
          text = text.slice(0, -suffix.length).trim();
          changed = true;
        }
      }
    }
    return text || null;
  }

  /** Only absolute https URLs leave this file. */
  function httpsUrl(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text) return null;
    let url = null;
    if (/^https:\/\//i.test(text)) url = text;
    else if (text.slice(0, 2) === "//") url = "https:" + text;
    if (!url) return null;
    return url.length > RULES.maxUrlChars ? url.slice(0, RULES.maxUrlChars) : url;
  }

  function finite(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  }

  /** True only for a whole segment that is a view count, never for a year. */
  function isViewCount(text) {
    return typeof text === "string" && RULES.views.segment.test(text);
  }

  function textOf(node) {
    if (!node) return null;
    try {
      const raw = node.textContent;
      if (typeof raw !== "string") return null;
      const text = raw.replace(/\s+/g, " ").trim();
      return text || null;
    } catch (_) {
      return null;
    }
  }

  function attrOf(node, name) {
    if (!node || typeof node.getAttribute !== "function") return null;
    try {
      return node.getAttribute(name);
    } catch (_) {
      return null;
    }
  }

  function queryOne(doc, selector) {
    if (!doc || typeof doc.querySelector !== "function") return null;
    try {
      return doc.querySelector(selector);
    } catch (_) {
      return null;
    }
  }

  function queryAll(doc, selector) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    try {
      const list = doc.querySelectorAll(selector);
      if (!list) return [];
      const out = [];
      for (let i = 0; i < list.length; i += 1) out.push(list[i]);
      return out;
    } catch (_) {
      return [];
    }
  }

  function firstMatch(doc, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    for (let i = 0; i < list.length; i += 1) {
      const hit = queryOne(doc, list[i]);
      if (hit) return hit;
    }
    return null;
  }

  /** Every anchor matched by any selector, in document order, deduplicated. */
  function collectAnchors(doc, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const out = [];
    for (let s = 0; s < list.length; s += 1) {
      const hits = queryAll(doc, list[s]);
      for (let i = 0; i < hits.length; i += 1) {
        if (out.indexOf(hits[i]) === -1) out.push(hits[i]);
      }
    }
    return out;
  }


  function hrefOf(loc) {
    try {
      if (!loc) return null;
      if (typeof loc === "string") return loc.trim() || null;
      const href = loc.href;
      return typeof href === "string" && href.trim() ? href.trim() : null;
    } catch (_) {
      return null;
    }
  }

  function parseHref(href) {
    if (typeof href !== "string") return null;
    const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i.exec(href);
    if (!m) return null;
    return { protocol: m[1].toLowerCase() + ":", host: m[2].toLowerCase().split(":")[0] };
  }

  function sourceForHref(href) {
    const parts = parseHref(href);
    if (!parts || parts.protocol !== "https:") return null;
    if (RULES.hosts["youtube-music"].indexOf(parts.host) !== -1) return "youtube-music";
    return null;
  }

  function mediaIdFrom(href) {
    if (typeof href !== "string") return null;
    const query = /[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/.exec(href);
    if (query) return query[1];
    const path = /\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(href);
    if (path) return path[1];
    return null;
  }

  /**
   * Resolve an anchor href against the current page URL. This file is a
   * classic content script evaluated in a bare `vm`, so the `URL` global does
   * not exist; scheme, origin and directory resolution are done by hand.
   * Unresolvable or dot-relative paths stay null: a wrong URL is worse than
   * none, and a link is never invented.
   */
  function absoluteUrl(href, base) {
    if (typeof href !== "string") return null;
    const raw = stripInvisible(href).trim();
    if (!raw) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : null;
    }
    const baseMatch = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]+)([^?#]*)/i.exec(
      typeof base === "string" ? stripInvisible(base).trim() : ""
    );
    if (!baseMatch) return null;
    if (raw.slice(0, 2) === "//") return baseMatch[1] + raw;
    if (raw.charAt(0) === ".") return null;
    const origin = baseMatch[1] + "//" + baseMatch[2];
    const basePath = baseMatch[3] || "/";
    if (raw.charAt(0) === "/") return origin + raw;
    if (raw.charAt(0) === "?" || raw.charAt(0) === "#") return origin + basePath + raw;
    const dir = basePath.slice(0, basePath.lastIndexOf("/") + 1) || "/";
    return origin + dir + raw;
  }

  /**
   * The path of an absolute URL, query and fragment dropped. Classification
   * must never read the query: `?next=/browse/MPRE…` is not an album link.
   */
  function pathOf(href) {
    if (typeof href !== "string") return null;
    const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(stripInvisible(href).trim());
    if (!m) return null;
    return m[1] || "/";
  }

  function pathStartsWith(href, prefix) {
    const path = pathOf(href);
    return path !== null && path.slice(0, prefix.length) === prefix;
  }

  function pageUrlFor(href, source) {
    if (!href || !source) return null;
    const parts = parseHref(href);
    if (!parts || parts.protocol !== "https:") return null;
    if ((RULES.hosts[source] || []).indexOf(parts.host) === -1) return null;
    const url = stripInvisible(href).split("#")[0].trim();
    return url.length > RULES.maxUrlChars ? url.slice(0, RULES.maxUrlChars) : url;
  }


  /** `M:SS / M:SS` as the player bar shows it for the title in the same bar. */
  function parseClock(value) {
    const text = clean(value);
    if (!text) return null;
    const m = /^(\d{1,3}):([0-5]?\d)\s*\/\s*(\d{1,3}):([0-5]?\d)$/.exec(text);
    if (!m) return null;
    const position = Number(m[1]) * 60 + Number(m[2]);
    const duration = Number(m[3]) * 60 + Number(m[4]);
    if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return null;
    return { position: Math.min(position, duration), duration: duration };
  }

  /** Two displayed clocks that disagree; not the same as no clock at all. */
  const CLOCK_CONFLICT = { conflict: true };

  /**
   * A player-bar clock is evidence only when every displayed clock agrees.
   * The class list is a fast path; a pattern scan of the same player bar is
   * the fallback, so a markup rename cannot silently restore stale timing.
   * A disagreement is reported as a conflict: reading it as "no clock" would
   * fall through to the media element and stamp the stale pair it just caught.
   */
  function readMusicTime(doc) {
    let found = null;
    function consider(nodes) {
      for (let i = 0; i < nodes.length; i += 1) {
        const clock = parseClock(textOf(nodes[i]));
        if (!clock) continue;
        if (found && (found.position !== clock.position || found.duration !== clock.duration)) return false;
        found = clock;
      }
      return true;
    }
    const selectors = RULES.dom.musicTime;
    for (let s = 0; s < selectors.length; s += 1) {
      if (!consider(queryAll(doc, selectors[s]))) return CLOCK_CONFLICT;
    }
    if (!found && !consider(queryAll(doc, RULES.dom.musicTimeScan))) return CLOCK_CONFLICT;
    return found;
  }

  /**
   * The player's own ARIA progress bar is the user-visible clock. Its pair is
   * authoritative for position/duration when present: the element and the
   * displayed M:SS clock can both lag the UI (DASH/music-video durations keep
   * growing), so neither may override it. A pair is used only when both ends
   * are finite, the max is positive and the position sits inside [0, max].
   */
  function readProgressBar(doc) {
    function pair(node, positionOf, maxOf) {
      if (!node) return null;
      const position = positionOf(node);
      const duration = maxOf(node);
      if (position === null || duration === null || duration <= 0 || position > duration) return null;
      return { position: position, duration: duration };
    }
    return pair(
      queryOne(doc, "#progress-bar"),
      function (node) { return finite(attrOf(node, "aria-valuenow")); },
      function (node) { return finite(attrOf(node, "aria-valuemax")); }
    ) || pair(
      queryOne(doc, "input.ytMusicMiniPlayerProgressBar"),
      function (node) { return finite(node.value); },
      function (node) { return finite(node.max); }
    );
  }

  /**
   * Playback rate belongs to the playing media element, never to the clock.
   * Prefer the chosen element, then a single playing element, then the element
   * whose duration matches the authoritative UI total; a playing element with
   * a finite rate is never dropped just because timing came from the bar.
   */
  function playbackRateFrom(entries, pick, progress) {
    if (pick && typeof pick.rate === "number") return pick.rate;
    const playing = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].paused === false && typeof entries[i].rate === "number") playing.push(entries[i]);
    }
    if (playing.length === 1) return playing[0].rate;
    if (progress) {
      for (let j = 0; j < entries.length; j += 1) {
        const entry = entries[j];
        if (typeof entry.rate === "number" && entry.duration !== null &&
            Math.abs(entry.duration - progress.duration) <= RULES.timing.toleranceSeconds) {
          return entry.rate;
        }
      }
    }
    return playing.length ? playing[0].rate : null;
  }

  /** MediaSession playback is the page's own word, independent of a media element. */
  function readPlaybackState(nav) {
    try {
      const value = nav && nav.mediaSession ? nav.mediaSession.playbackState : null;
      return value === "playing" || value === "paused" ? value : null;
    } catch (_) {
      return null;
    }
  }

  function readVideoEntries(doc) {
    const els = queryAll(doc, RULES.dom.video);
    const out = [];
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i];
      const duration = finite(el.duration);
      let position = finite(el.currentTime);
      if (duration !== null && duration > 0 && position !== null && position > duration) {
        position = duration;
      }
      out.push({
        duration: duration !== null && duration > 0 ? duration : null,
        elapsed: position,
        paused: typeof el.paused === "boolean" ? el.paused : true,
        rate: finite(el.playbackRate),
        source: typeof el.currentSrc === "string" && el.currentSrc
          ? el.currentSrc
          : typeof el.src === "string" && el.src ? el.src : null
      });
    }
    return out;
  }

  /**
   * Pick the media element that belongs to the current title. Document order
   * never decides: with a player-bar clock, only a matching duration is that
   * song's media element; without one, a lone playing element is the evidence.
   * Otherwise timing is withheld rather than borrowed from a stale, hidden or
   * paused element.
   */
  function chooseVideo(entries, musicTime) {
    if (!entries.length) return { entry: null, coherent: false, useClock: Boolean(musicTime) };
    const timed = [];
    for (let t = 0; t < entries.length; t += 1) {
      if (entries[t].duration !== null) timed.push(entries[t]);
    }
    if (!timed.length) return { entry: entries[0], coherent: false, useClock: Boolean(musicTime) };

    if (musicTime) {
      const matched = [];
      for (let m = 0; m < timed.length; m += 1) {
        if (Math.abs(timed[m].duration - musicTime.duration) <= RULES.timing.toleranceSeconds) {
          matched.push(timed[m]);
        }
      }
      return matched.length === 1 ? { entry: matched[0], coherent: true } : { entry: null, coherent: false };
    }

    const playing = [];
    for (let p = 0; p < timed.length; p += 1) {
      if (timed[p].paused === false) playing.push(timed[p]);
    }
    if (playing.length === 1) return { entry: playing[0], coherent: true };
    if (playing.length > 1) {
      for (let q = 1; q < playing.length; q += 1) {
        const sameElapsed = playing[q].elapsed === playing[0].elapsed ||
          (typeof playing[q].elapsed === "number" && typeof playing[0].elapsed === "number" &&
            Math.abs(playing[q].elapsed - playing[0].elapsed) <= RULES.timing.toleranceSeconds);
        if (Math.abs(playing[q].duration - playing[0].duration) > RULES.timing.toleranceSeconds || !sameElapsed) {
          return { entry: null, coherent: false };
        }
      }
      return { entry: playing[0], coherent: true };
    }
    if (timed.length === 1) return { entry: timed[0], coherent: true };
    return { entry: null, coherent: false };
  }


  function pickArtwork(artwork) {
    if (!artwork) return null;
    const list = Array.isArray(artwork) ? artwork : [artwork];
    let best = null;
    let bestArea = -1;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      const src = typeof entry === "string" ? entry : entry && entry.src;
      const url = httpsUrl(src);
      if (!url) continue;
      let area = i; // document order is the tiebreak
      const sizes = typeof entry === "object" && entry ? entry.sizes : null;
      if (typeof sizes === "string") {
        const m = /^(\d+)\s*x\s*(\d+)$/.exec(sizes.trim());
        if (m) area = Number(m[1]) * Number(m[2]);
      }
      if (area >= bestArea) {
        bestArea = area;
        best = url;
      }
    }
    return best;
  }

  function readMediaSession(nav) {
    try {
      const metadata = nav && nav.mediaSession ? nav.mediaSession.metadata : null;
      if (!metadata) return null;
      const session = {
        title: clean(metadata.title),
        artist: clean(metadata.artist),
        album: clean(metadata.album),
        artwork: pickArtwork(metadata.artwork)
      };
      if (!session.title && !session.artist && !session.album && !session.artwork) return null;
      return session;
    } catch (_) {
      return null;
    }
  }


  function flattenJsonLd(data) {
    let out = [];
    if (!data) return out;
    if (Array.isArray(data)) {
      for (let i = 0; i < data.length; i += 1) out = out.concat(flattenJsonLd(data[i]));
      return out;
    }
    if (typeof data !== "object") return out;
    if (Array.isArray(data["@graph"])) {
      for (let g = 0; g < data["@graph"].length; g += 1) out = out.concat(flattenJsonLd(data["@graph"][g]));
    }
    if (data["@type"]) out.push(data);
    return out;
  }

  function typeNames(item) {
    const raw = item["@type"];
    const list = Array.isArray(raw) ? raw : [raw];
    const names = [];
    for (let i = 0; i < list.length; i += 1) {
      if (typeof list[i] === "string") names.push(list[i].toLowerCase());
    }
    return names;
  }

  function dig(item, path) {
    const parts = path.split(".");
    let cur = item;
    for (let i = 0; i < parts.length; i += 1) {
      if (!cur || typeof cur !== "object") return null;
      cur = cur[parts[i]];
    }
    return cur;
  }

  /** An author may be a string, a Person, or an array of either. */
  function authorName(value) {
    if (!value) return null;
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const hit = authorName(value[i]);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof value === "object") return clean(value.name);
    return null;
  }

  function figureUrl(value) {
    if (!value) return null;
    if (typeof value === "string") return httpsUrl(value);
    if (Array.isArray(value)) {
      let best = null;
      let bestArea = -1;
      for (let i = 0; i < value.length; i += 1) {
        const entry = value[i];
        const url = figureUrl(entry);
        if (!url) continue;
        let area = i;
        const width = typeof entry === "object" && entry ? Number(entry.width) : Number.NaN;
        const height = typeof entry === "object" && entry ? Number(entry.height) : Number.NaN;
        if (Number.isFinite(width) && Number.isFinite(height)) area = width * height;
        if (area >= bestArea) {
          bestArea = area;
          best = url;
        }
      }
      return best;
    }
    if (typeof value === "object") return httpsUrl(value.url || value.contentUrl);
    return null;
  }

  function isoDuration(value) {
    if (typeof value !== "string") return null;
    const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
      value.trim()
    );
    if (!m) return null;
    const seconds =
      Number(m[1] || 0) * 86400 +
      Number(m[2] || 0) * 3600 +
      Number(m[3] || 0) * 60 +
      Number(m[4] || 0);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.round(seconds * 1000) / 1000;
  }

  function readJsonLd(doc) {
    const nodes = queryAll(doc, RULES.dom.jsonLd);
    let found = null;
    for (let n = 0; n < nodes.length; n += 1) {
      const raw = textOf(nodes[n]);
      if (!raw) continue;
      var data;
      try {
        data = JSON.parse(raw);
      } catch (_) {
        continue; // malformed JSON-LD is never fatal
      }
      const items = flattenJsonLd(data);
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const names = typeNames(item);
        let wanted = false;
        for (let t = 0; t < names.length; t += 1) {
          if (RULES.jsonLd.types.indexOf(names[t]) !== -1) {
            wanted = true;
            break;
          }
        }
        if (!wanted) continue;

        const name = clean(dig(item, "name"));
        const author = authorName(dig(item, "author"));
        const artwork = figureUrl(dig(item, "thumbnailUrl")) || figureUrl(dig(item, "image"));
        const duration = isoDuration(dig(item, "duration"));
        if (!name && !author && !artwork && duration === null) continue;

        if (!found) found = { name: null, author: null, artwork: null, duration: null };
        if (!found.name && name) found.name = name;
        if (!found.author && author) found.author = author;
        if (!found.artwork && artwork) found.artwork = artwork;
        if (found.duration === null && duration !== null) found.duration = duration;
      }
    }
    return found;
  }


  function readYoutubeDom(doc) {
    return {
      title: clean(textOf(firstMatch(doc, RULES.dom.title))),
      channel: clean(textOf(firstMatch(doc, RULES.dom.channel))),
      artwork: httpsUrl(attrOf(queryOne(doc, RULES.dom.ogImage), "content"))
    };
  }

  function readMusicDom(doc, base) {
    const byline = clean(textOf(queryOne(doc, RULES.dom.musicByline)));
    let views = null;
    if (byline) {
      const parts = byline.split("•");
      for (let i = 0; i < parts.length; i += 1) {
        const segment = clean(parts[i]);
        if (segment && !views && isViewCount(segment)) views = segment;
      }
    }

    const anchors = collectAnchors(doc, RULES.dom.musicBylineLinks);
    const artistNames = [];
    let artistUrl = null;
    let artistSeen = false;
    let albumAnchor = null;
    let albumHref = null;
    for (let a = 0; a < anchors.length; a += 1) {
      const anchor = anchors[a];
      const href = attrOf(anchor, "href");
      const resolved = href ? absoluteUrl(href, base) : null;
      if (!resolved) continue;
      if (pathStartsWith(resolved, "/channel/")) {
        if (!artistSeen) {
          artistSeen = true;
          artistUrl = pageUrlFor(resolved, "youtube-music");
        }
        const name = clean(textOf(anchor));
        if (name) artistNames.push(name);
      }
      if (!albumAnchor && pathStartsWith(resolved, "/browse/MPRE")) {
        albumAnchor = anchor;
        albumHref = resolved;
      }
    }
    if (!albumAnchor) {
      const fallbackAnchors = queryAll(doc, RULES.dom.musicAlbumLink);
      for (let f = fallbackAnchors.length - 1; f >= 0; f -= 1) {
        const fallbackHref = absoluteUrl(attrOf(fallbackAnchors[f], "href"), base);
        if (fallbackHref && pathStartsWith(fallbackHref, "/browse/MPRE")) {
          albumAnchor = fallbackAnchors[f];
          albumHref = fallbackHref;
          break;
        }
      }
    }

    let trackId = null;
    const titleLink = firstMatch(doc, RULES.dom.musicTitleLink);
    if (titleLink) trackId = mediaIdFrom(attrOf(titleLink, "href"));
    const fallbacks = RULES.dom.trackIdFallbacks;
    for (let t = 0; t < fallbacks.length && !trackId; t += 1) {
      const fallbackNode = queryOne(doc, fallbacks[t]);
      trackId = fallbackNode ? mediaIdFrom(attrOf(fallbackNode, "href")) : null;
    }
    if (!trackId) trackId = mediaIdFrom(base);

    return {
      title: clean(textOf(queryOne(doc, RULES.dom.musicTitle))),
      channel: artistNames.length ? clean(artistNames.join("; ")) : null,
      album: albumAnchor ? clean(textOf(albumAnchor)) : null,
      views: views,
      artwork: httpsUrl(attrOf(firstMatch(doc, RULES.dom.musicArtwork), "src")),
      artistUrl: artistUrl,
      albumUrl: albumAnchor ? pageUrlFor(albumHref, "youtube-music") : null,
      trackId: trackId
    };
  }


  /**
   * The document title is the last fallback, and it names the site on every
   * browse page: Home, Search and Explore share this host with the player.
   * A bare site label is therefore not a track, and it never becomes one on
   * its own - the player bar, MediaSession, JSON-LD and og:title all still
   * outrank it, so a real song keeps its name.
   */
  function safeDocumentTitle(doc) {
    let title = null;
    try {
      title = doc ? cleanDocumentTitle(doc.title) : null;
    } catch (_) {
      return null;
    }
    if (!title) return null;
    return RULES.noise.siteTitles.indexOf(title.toLowerCase()) === -1 ? title : null;
  }

  function safeVisible(doc) {
    try {
      return Boolean(doc) && doc.visibilityState === "visible";
    } catch (_) {
      return false;
    }
  }

  function readUnsafe(doc, nav, loc) {
    chosenSource = null;
    chosenClockAgrees = false;
    titleFallback = false;
    let href = hrefOf(loc);
    if (!href) href = hrefOf(doc && doc.location);

    const source = sourceForHref(href);
    if (!source) return null;
    const requiresMediaId = RULES.eligibility.requiresMediaId.indexOf(source) !== -1;
    const mediaId = mediaIdFrom(href);
    if (requiresMediaId && !mediaId) return null;

    const clock = readMusicTime(doc);
    const clockConflict = clock === CLOCK_CONFLICT;
    const musicTime = clockConflict ? null : clock;
    const progress = readProgressBar(doc);
    const playbackState = readPlaybackState(nav);
    const videoEntries = readVideoEntries(doc);
    const chosen = clockConflict
      ? { entry: null, coherent: false, conflict: true }
      : chooseVideo(videoEntries, musicTime);
    const pick = chosen.entry;
    chosenSource = chosen.coherent && pick ? pick.source : null;
    /**
     * Local ownership evidence only: the chosen element may match the clock's
     * total while its playhead still belongs to the outgoing song. This never
     * changes extraction or the wire state; the hold gate alone reads it.
     */
    if (chosenSource && musicTime && typeof pick.elapsed === "number") {
      chosenClockAgrees =
        Math.abs(pick.elapsed - musicTime.position) <= RULES.timing.toleranceSeconds;
    }
    const session = readMediaSession(nav);
    const ld = readJsonLd(doc);
    const dom = readMusicDom(doc, href);
    const ogTitle = clean(attrOf(queryOne(doc, RULES.dom.ogTitle), "content"));
    const documentTitle = safeDocumentTitle(doc);

    /**
     * Every source above the document title names the track itself. The
     * document title is the only one that cannot: on a browse page it names
     * the site, and during an SPA handover it still names the previous song.
     * The caller may not cache a read that stands on it alone.
     */
    const sourceTitle = (session && session.title) || dom.title || (ld && ld.name) || ogTitle;
    const title = sourceTitle || documentTitle;
    titleFallback = !sourceTitle && Boolean(documentTitle);
    const channel = dom.channel || (session && session.artist) || (ld && ld.author);
    const album = dom.album || (session && session.album);
    const artwork = (session && session.artwork) || dom.artwork || (ld && ld.artwork);

    const trackId = dom.trackId || mediaId;
    const trackUrl = trackId ? "https://music.youtube.com/watch?v=" + trackId : null;

    if (!title) {
      /**
       * A cold replay can arrive before any page text exists. Route it only
       * when the URL and the player-bar link name the exact same current
       * video, the page is playing, and the clock did not conflict. The worker
       * may fill text from its cache; no title, total or playhead is invented.
       */
      const warmIdEligible = source === "youtube-music" &&
        playbackState === "playing" && !clockConflict &&
        Boolean(mediaId) && Boolean(dom.trackId) && dom.trackId === mediaId;
      if (!warmIdEligible) return null;
    }

    let duration = null;
    let position = null;
    if (progress) {
      duration = progress.duration;
      position = progress.position;
    } else if (chosen.coherent && pick && pick.duration !== null) {
      duration = pick.duration;
      position = pick.elapsed;
    } else if (!clockConflict && chosen.useClock && musicTime) {
      duration = musicTime.duration;
      position = musicTime.position;
    } else if (!clockConflict && !musicTime && ld) {
      duration = ld.duration;
    }
    const paused = chosen.coherent && pick ? pick.paused
      : playbackState === "playing" ? false
      : playbackState === "paused" ? true
      : true;
    /**
     * A total with no measured playhead publishes metadata only. JSON-LD can
     * describe a resumed mid-track player, so 0 would be a guess, not a start:
     * the bar, the element and the clock all declined to name a position. The
     * pair stays absent until a real playhead arrives; a remembered total can
     * still pair with that measured position downstream.
     */
    if (duration !== null && position !== null && position > duration) position = duration;

    return {
      title: title || null,
      channel: channel || null,
      album: album || null,
      views: dom.views || null,
      artworkUrl: artwork || null,
      trackUrl: trackUrl,
      artistUrl: dom.artistUrl,
      albumUrl: dom.albumUrl,
      pageUrl: pageUrlFor(href, source),
      mediaId: mediaId,
      duration: duration,
      position: position,
      paused: paused,
      playbackRate: progress ? playbackRateFrom(videoEntries, pick, progress) : (pick ? pick.rate : null),
      visible: safeVisible(doc)
    };
  }

  function readTimingUnsafe(doc, nav, loc) {
    const href = hrefOf(loc) || hrefOf(doc && doc.location);
    if (!sourceForHref(href)) return null;
    const progress = readProgressBar(doc);
    const clock = progress ? null : readMusicTime(doc);
    const clockConflict = clock === CLOCK_CONFLICT;
    const musicTime = clockConflict ? null : clock;
    const videoEntries = readVideoEntries(doc);
    const chosen = clockConflict ? { entry: null, coherent: false } : chooseVideo(videoEntries, musicTime);
    const pick = chosen.entry;
    chosenSource = chosen.coherent && pick ? pick.source : null;
    chosenClockAgrees = Boolean(chosenSource && musicTime && typeof pick.elapsed === "number" &&
      Math.abs(pick.elapsed - musicTime.position) <= RULES.timing.toleranceSeconds);

    let duration = null;
    let position = null;
    if (progress) {
      duration = progress.duration;
      position = progress.position;
    } else if (chosen.coherent && pick && pick.duration !== null) {
      duration = pick.duration;
      position = pick.elapsed;
    } else if (!clockConflict && chosen.useClock && musicTime) {
      duration = musicTime.duration;
      position = musicTime.position;
    }
    if (duration !== null && position !== null && position > duration) position = duration;

    const playbackState = readPlaybackState(nav);
    const paused = chosen.coherent && pick ? pick.paused
      : playbackState === "playing" ? false
      : playbackState === "paused" ? true
      : true;
    return {
      duration,
      position,
      paused,
      playbackRate: progress ? playbackRateFrom(videoEntries, pick, progress) : (pick ? pick.rate : null),
    };
  }

  function readTiming(doc, nav, loc) {
    try {
      return readTimingUnsafe(doc, nav, loc);
    } catch (_) {
      return null;
    }
  }

  function read(doc, nav, loc) {
    try {
      return readUnsafe(doc, nav, loc);
    } catch (_) {
      return null;
    }
  }

  root.YoutubeExtract = {
    sourceForLocation: function (loc) {
      try {
        return sourceForHref(hrefOf(loc));
      } catch (_) {
        return null;
      }
    },
    /** Local-only evidence: which media source the last read actually used. */
    mediaSourceOf: function () {
      return chosenSource;
    },
    /** Local-only evidence: the chosen playhead agreed with the shown clock. */
    clockAgreesOf: function () {
      return chosenClockAgrees;
    },
    /** Local-only evidence: the last read's title rests on document.title alone. */
    titleFallbackOf: function () {
      return titleFallback;
    },
    readTiming: readTiming,
    read: read
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
