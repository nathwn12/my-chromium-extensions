/**
 * Crunchy Presence — DOM extraction.
 *
 * Loaded by the manifest as a *classic* content script (Chrome cannot load
 * content scripts as ES modules), so it exposes `globalThis.CrunchyrollExtract`.
 * `content.js` consumes it; the test suite evaluates this file in a `vm`
 * sandbox with a fake document/navigator, so every DOM touch stays behind the
 * injected `doc` / `nav` arguments.
 *
 * Rule of this file: never throw. Every field is nullable; a malformed page
 * yields nulls, never an exception.
 */
(function (root) {
  "use strict";

  /** Every tunable selector, regex and cap lives here. */
  const RULES = {
    maxChars: 128,

    noise: {
      prefixes: ["Watch ", "Watching "],
      suffixes: [" - Crunchyroll", " | Crunchyroll", " - Crunchyroll.", " on Crunchyroll"]
    },

    mediaSession: {
      title: "title",
      series: ["artist", "album"]
    },

    jsonLd: {
      script: 'script[type="application/ld+json"]',
      types: ["videoobject", "tvepisode", "episode"],
      fields: {
        name: "name",
        series: "partOfSeries.name",
        seriesUrl: ["partOfSeries.@id", "partOfSeason.@id"],
        episodeUrl: ["url", "@id"],
        season: "partOfSeason.seasonNumber",
        episode: "episodeNumber",
        artwork: ["thumbnailUrl", "image"],
        description: "description",
        duration: "duration"
      }
    },

    meta: {
      title: 'meta[property="og:title"]',
      image: 'meta[property="og:image"]',
      imageFallback: 'meta[name="twitter:image"]',
      canonical: 'link[rel="canonical"]',
      url: 'meta[property="og:url"]',
      description: 'meta[name="description"]',
      ogDescription: 'meta[property="og:description"]'
    },

    synopsis: {
      minChars: 40,
      maxChars: 1000,
      dom: ['*[class*="expandable-section" i]'],
      watchPrefix: /^Watch\b.*?\bon Crunchyroll\b[.,!?]?\s*/i,
      terms: /\b(we'?ve updated our terms|updated our terms|terms of (use|service)|privacy (policy|notice)|cookie (policy|consent))\b/i,
      languages: [
        "english",
        "spanish",
        "español",
        "espanol",
        "portuguese",
        "português",
        "portugues",
        "french",
        "français",
        "francais",
        "german",
        "deutsch",
        "italian",
        "italiano",
        "russian",
        "русский",
        "arabic",
        "hindi",
        "japanese",
        "korean",
        "chinese",
        "tamil",
        "telugu"
      ]
    },

    title: {
      patterns: [
        { name: "sxxexx", re: /\bS(\d{1,3})\s?E(\d{1,4})\b/i, season: 1, episode: 2, deriveSeries: true },
        { name: "seasonEpisode", re: /\bSeason\s+(\d{1,3})\s+Episode\s+(\d{1,4})\b/i, season: 1, episode: 2, deriveSeries: true },
        { name: "episodeOnly", re: /\bEp?\.?\s?(\d{1,4})\b/i, episode: 1, deriveSeries: true }
      ]
    },

    dom: {
      video: ["#player-container video", "video"],
      headings: ["h1", "h2"],
      episode: "h1.title",
      series: "a > h4",
      button: "a.show-title-link",
      testId: "[data-testid]",
      ancestorDepth: 8,
      watchPath: /\/watch\/(G[A-Z0-9]+)(?:[/?#]|$)/,
      generic: [
        "crunchyroll",
        "watch",
        "video",
        "episode",
        "series",
        "home",
        "sign in",
        "premium",
        "explore",
        "browse",
        "search",
        "news",
        "games",
        "account",
        "settings"
      ]
    }
  };


  function clean(value) {
    if (typeof value !== "string") return null;
    let text = value
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u061C\u180E]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    let changed = true;
    let i;
    while (changed) {
      changed = false;
      for (i = 0; i < RULES.noise.prefixes.length; i += 1) {
        const p = RULES.noise.prefixes[i];
        if (text.length > p.length && text.slice(0, p.length).toLowerCase() === p.toLowerCase()) {
          text = text.slice(p.length).trim();
          changed = true;
        }
      }
      for (i = 0; i < RULES.noise.suffixes.length; i += 1) {
        const s = RULES.noise.suffixes[i];
        if (text.length > s.length && text.slice(-s.length).toLowerCase() === s.toLowerCase()) {
          text = text.slice(0, -s.length).trim();
          changed = true;
        }
      }
    }
    if (!text) return null;
    return text.length > RULES.maxChars ? text.slice(0, RULES.maxChars) : text;
  }

  function cleanUrl(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text) return null;
    if (/^https?:\/\//i.test(text)) return text.length > 1024 ? text.slice(0, 1024) : text;
    if (text.slice(0, 2) === "//") return "https:" + text;
    return null;
  }

  /**
   * Direct links may only leave this file as an absolute https URL.
   * A relative reference is resolved against the page URL (which must itself
   * be https), never against an http base.
   */
  function absoluteHttps(value, base) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text) return null;
    if (/^https:\/\//i.test(text)) return text.length > 1024 ? text.slice(0, 1024) : text;
    if (text.slice(0, 2) === "//") return ("https:" + text).slice(0, 1024);
    if (text.charAt(0) === "/" && typeof base === "string" && /^https:\/\//i.test(base)) {
      const origin = /^(https:\/\/[^/]+)/i.exec(base);
      if (origin) return (origin[1] + text).slice(0, 1024);
    }
    return null;
  }

  function stripQuotes(text) {
    const pairs = { '"': '"', "'": "'", "\u201c": "\u201d", "\u2018": "\u2019" };
    let out = text;
    while (out.length >= 2) {
      const first = out.charAt(0);
      if (!pairs[first] || pairs[first] !== out.charAt(out.length - 1)) break;
      out = out.slice(1, -1).trim();
    }
    return out;
  }

  /** Remove the leading "Watch … on Crunchyroll." clause from a meta description. */
  function stripWatchPrefix(value) {
    if (typeof value !== "string") return value;
    return value.replace(RULES.synopsis.watchPrefix, "");
  }

  function isLanguageList(text) {
    const parts = text.split(",");
    if (parts.length < 4) return false;
    let hits = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i].trim().toLowerCase();
      if (!part || part.split(/\s+/).length > 3) return false;
      if (RULES.synopsis.languages.indexOf(part) !== -1) hits += 1;
    }
    return hits >= 2;
  }

  function isBoilerplate(text) {
    const lower = text.toLowerCase();
    if (lower.indexOf("watch ") === 0 && lower.indexOf(" on crunchyroll") !== -1) return true;
    if (/\bstream\b/i.test(text) && /crunchyroll/i.test(text)) return true;
    if (/\b(premium|sign\s?-?up|subscribe|free\s+trial)\b/i.test(text)) return true;
    if (RULES.synopsis.terms.test(text)) return true;
    if (isLanguageList(text)) return true;
    return false;
  }

  /** Synopsis text: full length for later smart truncation, never boilerplate. */
  function cleanSynopsis(value) {
    if (typeof value !== "string") return null;
    const text = stripQuotes(
      value.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u061C\u180E]/g, "").replace(/\s+/g, " ").trim()
    );
    if (!text || text.length < RULES.synopsis.minChars) return null;
    if (isBoilerplate(text)) return null;
    return text.length > RULES.synopsis.maxChars ? text.slice(0, RULES.synopsis.maxChars) : text;
  }

  /**
   * The TVEpisode name is "<series> | <episode>" on the live page. Remove the
   * series half when it duplicates the resolved series, and still cut a leading
   * "<something> | " when no series resolved: the raw composite must never
   * reach the presence, whatever the page omitted.
   */
  function stripSeriesPrefix(name, series) {
    if (!name) return null;
    if (series) {
      const prefix = series + " | ";
      if (name.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
        return name.slice(prefix.length).trim() || null;
      }
    }
    const bar = name.indexOf(" | ");
    if (bar > 0) return name.slice(bar + 3).trim() || null;
    return name;
  }

  function finite(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  }

  function number(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * ISO-8601 duration -> seconds. Crunchyroll writes
   * "PT24M0.023999999999887223S" on the VideoObject, so hours, minutes,
   * seconds and days all parse; the result is rounded to whole milliseconds.
   */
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

  function textOf(node) {
    if (!node) return null;
    const raw = node.textContent;
    if (typeof raw !== "string") return null;
    const text = raw.replace(/\s+/g, " ").trim();
    return text || null;
  }

  function attrOf(node, name) {
    if (!node || typeof node.getAttribute !== "function") return null;
    return node.getAttribute(name);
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

  function isGeneric(text) {
    if (!text) return true;
    const lower = text.toLowerCase();
    for (let i = 0; i < RULES.dom.generic.length; i += 1) {
      if (lower === RULES.dom.generic[i]) return true;
    }
    return lower.length < 2;
  }


  function pickArtwork(artwork) {
    if (!artwork) return null;
    const list = Array.isArray(artwork) ? artwork : [artwork];
    let best = null;
    let bestArea = -1;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      const src = typeof entry === "string" ? entry : entry && entry.src;
      const url = cleanUrl(src);
      if (!url) continue;
      let area = -1;
      const sizes = typeof entry === "object" && entry ? entry.sizes : null;
      if (typeof sizes === "string") {
        const m = /^(\d+)\s*x\s*(\d+)$/.exec(sizes.trim());
        if (m) area = Number(m[1]) * Number(m[2]);
      }
      if (area < 0) area = i; // fall back to document order (later = larger)
      if (area >= bestArea) {
        bestArea = area;
        best = url;
      }
    }
    return best;
  }

  function readMediaSession(nav) {
    const md = nav && nav.mediaSession ? nav.mediaSession.metadata : null;
    if (!md) return null;
    const title = clean(md[RULES.mediaSession.title]);
    let series = null;
    for (let i = 0; i < RULES.mediaSession.series.length; i += 1) {
      const candidate = clean(md[RULES.mediaSession.series[i]]);
      if (candidate) {
        series = candidate;
        break;
      }
    }
    const artwork = pickArtwork(md.artwork);
    if (!title && !series && !artwork) return null;
    return { title: title, series: series, artwork: artwork };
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

  function figureUrl(value) {
    if (!value) return null;
    if (typeof value === "string") return cleanUrl(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const hit = figureUrl(value[i]);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof value === "object") return cleanUrl(value.url || value.contentUrl);
    return null;
  }

  function readJsonLd(doc) {
    const nodes = queryAll(doc, RULES.jsonLd.script);
    let found = null;
    for (let n = 0; n < nodes.length; n += 1) {
      const raw = nodes[n].textContent;
      if (typeof raw !== "string" || !raw.trim()) continue;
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
        const fields = RULES.jsonLd.fields;
        const name = clean(dig(item, fields.name));
        const series = clean(dig(item, fields.series));
        const season = number(dig(item, fields.season));
        const episode = number(dig(item, fields.episode));
        let artwork = null;
        for (let a = 0; a < fields.artwork.length; a += 1) {
          artwork = figureUrl(dig(item, fields.artwork[a]));
          if (artwork) break;
        }
        let seriesUrl = null;
        for (let u = 0; u < fields.seriesUrl.length; u += 1) {
          seriesUrl = figureUrl(dig(item, fields.seriesUrl[u]));
          if (seriesUrl) break;
        }
        let episodeUrl = null;
        for (let e = 0; e < fields.episodeUrl.length; e += 1) {
          episodeUrl = figureUrl(dig(item, fields.episodeUrl[e]));
          if (episodeUrl) break;
        }
        const description = cleanSynopsis(dig(item, fields.description));
        const duration = isoDuration(dig(item, fields.duration));
        if (
          !name &&
          !series &&
          season === null &&
          episode === null &&
          !artwork &&
          !seriesUrl &&
          !episodeUrl &&
          !description &&
          duration === null
        ) {
          continue;
        }
        if (!found) {
          found = {
            videoName: null,
            episodeName: null,
            series: null,
            season: null,
            episode: null,
            artwork: null,
            seriesUrl: null,
            episodeUrl: null,
            description: null,
            duration: null
          };
        }
        if (names.indexOf("videoobject") !== -1) {
          if (name && !found.videoName) found.videoName = name;
        } else if (name && !found.episodeName) {
          found.episodeName = name;
        }
        if (!found.series && series) found.series = series;
        if (found.season === null && season !== null) found.season = season;
        if (found.episode === null && episode !== null) found.episode = episode;
        if (!found.artwork && artwork) found.artwork = artwork;
        if (!found.seriesUrl && seriesUrl) found.seriesUrl = seriesUrl;
        if (!found.episodeUrl && episodeUrl) found.episodeUrl = episodeUrl;
        if (!found.description && description) found.description = description;
        if (found.duration === null && duration !== null) found.duration = duration;
      }
    }
    return found;
  }


  function readMeta(doc) {
    const title = clean(attrOf(queryOne(doc, RULES.meta.title), "content"));
    const image =
      cleanUrl(attrOf(queryOne(doc, RULES.meta.image), "content")) ||
      cleanUrl(attrOf(queryOne(doc, RULES.meta.imageFallback), "content"));
    if (!title && !image) return null;
    return { title: title, image: image };
  }


  function parseTitleText(text) {
    if (!text) return null;
    for (let i = 0; i < RULES.title.patterns.length; i += 1) {
      const rule = RULES.title.patterns[i];
      const m = rule.re.exec(text);
      if (!m) continue;
      const season = rule.season ? number(m[rule.season]) : null;
      const episode = rule.episode ? number(m[rule.episode]) : null;
      if (episode === null) continue;
      let series = null;
      if (rule.deriveSeries) {
        const before = text
          .slice(0, m.index)
          .replace(/[\s\-–—:|,]+$/, "")
          .replace(/[([{]+$/, "")
          .trim();
        series = before && before.length >= 2 ? clean(before) : null;
      }
      return { season: season, episode: episode, series: series };
    }
    return null;
  }


  function ancestorHeading(video) {
    let node = video;
    for (let depth = 0; depth < RULES.dom.ancestorDepth; depth += 1) {
      if (!node || !node.parentElement) break;
      node = node.parentElement;
      for (let h = 0; h < RULES.dom.headings.length; h += 1) {
        const heading = queryOne(node, RULES.dom.headings[h]);
        const text = clean(textOf(heading));
        if (text && !isGeneric(text)) return text;
      }
    }
    return null;
  }

  function readDomText(doc, video) {
    let seriesText = clean(textOf(queryOne(doc, RULES.dom.series)));
    if (!seriesText || isGeneric(seriesText)) seriesText = ancestorHeading(video);
    if (!seriesText || isGeneric(seriesText)) seriesText = documentHeading(doc);

    let episodeText = clean(textOf(queryOne(doc, RULES.dom.episode)));
    if (!episodeText || isGeneric(episodeText)) episodeText = testIdText(doc);

    if (!seriesText && !episodeText) return null;
    return {
      series: seriesText && !isGeneric(seriesText) ? seriesText : null,
      episode: episodeText && !isGeneric(episodeText) ? episodeText : null
    };
  }

  function documentHeading(doc) {
    for (let h = 0; h < RULES.dom.headings.length; h += 1) {
      const text = clean(textOf(queryOne(doc, RULES.dom.headings[h])));
      if (text && !isGeneric(text)) return text;
    }
    return null;
  }

  function testIdText(doc) {
    const nodes = queryAll(doc, RULES.dom.testId);
    for (let i = 0; i < nodes.length; i += 1) {
      const text = clean(textOf(nodes[i]));
      if (text && !isGeneric(text) && text.length <= RULES.maxChars) return text;
    }
    return null;
  }


  function domSynopsis(doc) {
    for (let s = 0; s < RULES.synopsis.dom.length; s += 1) {
      const nodes = queryAll(doc, RULES.synopsis.dom[s]);
      for (let i = 0; i < nodes.length; i += 1) {
        const text = cleanSynopsis(textOf(nodes[i]));
        if (text) return text;
      }
    }
    return null;
  }

  function readSeriesUrl(ld, doc, base) {
    const fromLd = ld && ld.seriesUrl ? absoluteHttps(ld.seriesUrl, base) : null;
    if (fromLd) return fromLd;

    const fromButton = absoluteHttps(attrOf(queryOne(doc, RULES.dom.button), "href"), base);
    if (fromButton) return fromButton;

    const heading = queryOne(doc, RULES.dom.series);
    let node = heading ? heading.parentElement : null;
    for (let depth = 0; node && depth < RULES.dom.ancestorDepth; depth += 1) {
      if (String(node.tagName || "").toUpperCase() === "A") {
        const fromAnchor = absoluteHttps(attrOf(node, "href"), base);
        if (fromAnchor) return fromAnchor;
      }
      node = node.parentElement;
    }
    return null;
  }

  /** The `/watch/<id>` token a URL names, or null. Same pattern as RULES.dom.watchPath. */
  function episodeIdFromUrl(href) {
    const match = RULES.dom.watchPath.exec(typeof href === "string" ? href : "");
    return match ? match[1] : null;
  }

  function readEpisodeUrl(ld, doc, base) {
    const fromLd = ld && ld.episodeUrl ? absoluteHttps(ld.episodeUrl, base) : null;
    if (fromLd) return fromLd;

    const canonical = absoluteHttps(attrOf(queryOne(doc, RULES.meta.canonical), "href"), base);
    if (canonical) return canonical;

    const og = absoluteHttps(attrOf(queryOne(doc, RULES.meta.url), "content"), base);
    if (og) return og;

    if (base && RULES.dom.watchPath.test(base)) return absoluteHttps(base, null);
    return null;
  }

  function readSynopsis(ld, doc) {
    if (ld && ld.description) return ld.description;

    const ogDescription = cleanSynopsis(
      attrOf(queryOne(doc, RULES.meta.ogDescription), "content")
    );
    if (ogDescription) return ogDescription;

    const metaDescription = cleanSynopsis(
      stripWatchPrefix(attrOf(queryOne(doc, RULES.meta.description), "content"))
    );
    if (metaDescription) return metaDescription;

    return domSynopsis(doc);
  }


  function extract(doc, nav) {
    doc = doc || root.document || {};
    nav = nav || root.navigator || {};

    const out = {
      series: null,
      episodeTitle: null,
      seasonNumber: null,
      episodeNumber: null,
      artworkUrl: null,
      seriesUrl: null,
      episodeUrl: null,
      synopsis: null,
      mediaId: null,
      mediaMismatch: false,
      duration: null,
      position: null,
      paused: null,
      playbackRate: null,
      hasVideo: false,
      signals: []
    };
    const signals = out.signals;

    let href = "";
    if (doc.location && typeof doc.location.href === "string") href = doc.location.href;
    else if (root.location && typeof root.location.href === "string") href = root.location.href;
    const mediaId = episodeIdFromUrl(href);

    const video = firstMatch(doc, RULES.dom.video);
    if (video) {
      out.hasVideo = true;
      signals.push("video");
      out.duration = finite(video.duration);
      out.position = finite(video.currentTime);
      out.paused = typeof video.paused === "boolean" ? video.paused : null;
      out.playbackRate = finite(video.playbackRate);
    }

    const session = readMediaSession(nav);
    if (session) {
      signals.push("mediaSession");
      if (session.series) out.series = session.series;
      if (session.artwork) out.artworkUrl = session.artwork;
    }

    const ld = readJsonLd(doc);
    if (ld) {
      signals.push("jsonLd");
      if (!out.series && ld.series) out.series = ld.series;
      if (out.seasonNumber === null && ld.season !== null) out.seasonNumber = ld.season;
      if (out.episodeNumber === null && ld.episode !== null) out.episodeNumber = ld.episode;
      if (!out.artworkUrl && ld.artwork) out.artworkUrl = ld.artwork;
      if (ld.duration !== null && (out.duration === null || out.duration <= 0)) {
        out.duration = ld.duration;
      }
    }

    let heading = null;
    if (RULES.dom.watchPath.test(href)) {
      heading = documentHeading(doc);
      if (heading && out.series && heading.toLowerCase() === out.series.toLowerCase()) heading = null;
    }
    const ldTitle = ld ? ld.videoName || stripSeriesPrefix(ld.episodeName, out.series) : null;
    out.episodeTitle = heading || ldTitle || (session && session.title) || null;

    const meta = readMeta(doc);
    if (meta) {
      signals.push("og");
      if (!out.artworkUrl && meta.image) out.artworkUrl = meta.image;
    }

    const titleSource = (meta && meta.title) || clean(doc.title);
    let parsed = parseTitleText(titleSource);
    if (!parsed && meta && meta.title) parsed = parseTitleText(clean(doc.title));
    if (parsed) {
      signals.push("title");
      if (out.seasonNumber === null) out.seasonNumber = parsed.season;
      if (out.episodeNumber === null) out.episodeNumber = parsed.episode;
      if (!out.series && parsed.series) out.series = parsed.series;
    } else if (!out.episodeTitle && meta && meta.title) {
      out.episodeTitle = meta.title;
    }

    const dom = readDomText(doc, video);
    if (dom && (dom.series || dom.episode)) {
      signals.push("dom");
      if (!out.series && dom.series) out.series = dom.series;
      if (!out.episodeTitle && dom.episode) out.episodeTitle = dom.episode;
      if (!out.episodeTitle && dom.series && out.series !== dom.series) out.episodeTitle = dom.series;
    }

    if (RULES.dom.watchPath.test(href)) signals.push("watchUrl");
    if (queryOne(doc, RULES.dom.button)) signals.push("button");

    out.seriesUrl = readSeriesUrl(ld, doc, href);
    out.episodeUrl = readEpisodeUrl(ld, doc, href);
    out.synopsis = readSynopsis(ld, doc);

    out.series = clean(out.series);
    out.episodeTitle = clean(out.episodeTitle);
    out.artworkUrl = cleanUrl(out.artworkUrl);
    out.seriesUrl = absoluteHttps(out.seriesUrl, href);
    out.episodeUrl = absoluteHttps(out.episodeUrl, href);
    out.synopsis = cleanSynopsis(out.synopsis);
    const episodeId = episodeIdFromUrl(out.episodeUrl);
    out.mediaId = mediaId;
    out.mediaMismatch = Boolean(mediaId && episodeId && mediaId !== episodeId);
    if (out.mediaMismatch) out.episodeUrl = null;
    out.seasonNumber = number(out.seasonNumber);
    out.episodeNumber = number(out.episodeNumber);
    out.duration = finite(out.duration);
    out.position = finite(out.position);
    out.playbackRate = finite(out.playbackRate);

    return out;
  }

  root.CrunchyrollExtract = { extract: extract, RULES: RULES };
})(typeof globalThis !== "undefined" ? globalThis : this);
