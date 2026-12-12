/**
 * youtube-music-presence — content script (classic script).
 *
 * Reads the page through `extract-youtube.js` (loaded first by the manifest)
 * and reports `{t:"presence-state", source, state}` /
 * `{t:"presence-gone", source, scope:"tab"}` to the service worker.
 *
 * Only the top frame may report: a subframe's state would overwrite the tab's
 * real activity. Media events, SPA navigation, visibility and pagehide drive
 * reports; a 1 s URL/title/pause poll covers the gaps, and predicts the running
 * position so a seek whose events were swallowed still re-aligns the card.
 * `timeupdate` is observed only for a large backward jump: a hidden tab can
 * loop a track with no seeking/seeked/ended/play event while Chrome throttles
 * the poll, and that jump is the only cheap signal the play restarted.
 */
(function () {
  "use strict";

  try {
    if (typeof top !== "undefined" && top && top !== globalThis) return;
  } catch (_) {
    return;
  }

  const EXTRACT = globalThis.YoutubeExtract;
  if (!EXTRACT || typeof EXTRACT.read !== "function") return;

  const MEDIA_EVENTS = [
    "loadedmetadata",
    "durationchange",
    "play",
    "pause",
    "seeking",
    "seeked",
    "ended",
    "ratechange",
    "emptied"
  ];
  const POLL_MS = 1000;
  const ENABLED_KEY = "enabled";
  const DEBUG_KEY = "debugTiming";
  const SOURCE = "youtube-music";
  const DRIFT_SECONDS = 2.5;
  const RATE_EPSILON = 0.01;
  const RATE_INTERVAL_MS = 2500;
  const SPA_SETTLE_MS = 250;
  const FRESH_POSITION_SECONDS = 2;
  /** A clock-only total under this many seconds cannot be a real new track. */
  const MIN_HANDOVER_TOTAL_SECONDS = 10;

  let lastHref = href();
  let lastSource = null;
  let lastTitle = null;
  let lastSample = null;
  let lastCredibleDuration = null;
  /** Card metadata of the last published sample, so a fill-in still sends. */
  let lastMeta = null;
  let cachedTrack = null;
  let lastReanchorAt = -Infinity;
  let pendingTiming = null;
  /** Local-only baseline: the last published timed sample. */
  let lastTimed = null;
  let loopSeekEvent = false;
  let reported = false;
  let settleTimer = null;
  let staleTimer = null;
  let pollTimer = null;
  let enabled = false;
  let enabledKnown = false;
  /** A reloaded extension cannot be reached from this page again. */
  let orphaned = false;
  let bootReported = false;
  let debugTiming = false;

  function href() {
    try {
      return location && typeof location.href === "string" ? location.href : "";
    } catch (_) {
      return "";
    }
  }

  function debugReport(result, cmd) {
    if (!debugTiming) return;
    try {
      chrome.runtime.sendMessage({
        t: "presence-debug-report",
        entry: { ts: Date.now(), hop: "content.report", cmd, ok: result === "sent", result },
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (_) {
    }
  }

  function watchDebug() {
    try {
      if (!chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.get([DEBUG_KEY], function (stored) {
        debugTiming = Boolean(stored && stored[DEBUG_KEY] === true);
      });
      if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
        chrome.storage.onChanged.addListener(function (changes, area) {
          if (area === "local" && changes && changes[DEBUG_KEY]) {
            debugTiming = changes[DEBUG_KEY].newValue === true;
          }
        });
      }
    } catch (_) {
    }
  }

  /**
   * Reports whether the message left the page. A thrown send is a dead
   * worker or a dead extension context, and the caller must not treat the
   * sample as published: the next tick retries it. Only an invalidated
   * extension context ends the retries, because no page can revive one; a
   * dead worker is woken by the next sendMessage.
   */
  function send(message) {
    if (orphaned) return false;
    debugReport("sent", message && message.t);
    try {
      chrome.runtime.sendMessage(message, function () {
        void chrome.runtime.lastError;
      });
      return true;
    } catch (error) {
      noteSendFailure(error);
      return false;
    }
  }

  /**
   * All this page can do about a reloaded extension is stop: its runtime is
   * gone, the worker holds no tab entry, and Chrome does not re-inject a
   * content script into an open tab. Stopping the poll keeps an orphan from
   * spending a read and a throw every second until the tab is reloaded.
   */
  function noteSendFailure(error) {
    let runtimeId = null;
    try {
      runtimeId = chrome.runtime ? chrome.runtime.id : null;
    } catch (_) {
      runtimeId = null;
    }
    const text = String((error && error.message) || error);
    if (typeof runtimeId === "string" && runtimeId && !/context invalidated/i.test(text)) return;
    orphaned = true;
    stopPoll();
  }

  /**
   * The player-bar link names the song on both pages; the page id exists only
   * on watch. One confirmed video id is the same song across layout swaps,
   * while a page id that disagrees with the bar stays a distinct identity.
   */
  function trackIdentity(state) {
    const urlId = watchId(state.trackUrl);
    const mediaId = typeof state.mediaId === "string" && VIDEO_ID.test(state.mediaId) ? state.mediaId : null;
    if (mediaId && urlId && mediaId !== urlId) return JSON.stringify(["conflict", urlId, mediaId]);
    const id = mediaId || urlId;
    if (id) return "video:" + id;
    return JSON.stringify([state.title || null, state.channel || null, state.trackUrl || null, null]);
  }

  function sampleIdentity(state) {
    return JSON.stringify([
      state.title || null,
      state.trackUrl || null,
      state.mediaId || null,
      typeof state.duration === "number" && isFinite(state.duration) ? state.duration : null
    ]);
  }

  function sourceEvidence() {
    return EXTRACT.mediaSourceOf ? EXTRACT.mediaSourceOf() : null;
  }

  function clockAgreement() {
    return Boolean(EXTRACT.clockAgreesOf && EXTRACT.clockAgreesOf());
  }

  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  function watchId(raw) {
    if (typeof raw !== "string") return null;
    const match = /^https:\/\/music\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})(?:[&#]|$)/.exec(raw);
    return match ? match[1] : null;
  }

  /**
   * A titleless playing sample is reportable only with the exact current
   * video: the page URL id and the player-bar track link must agree. The
   * worker fills its text from cache; this gate never invents a title or a
   * playhead, and it does not relax the worker's frame/source checks.
   */
  function warmTitleless(state) {
    if (!state || state.title) return false;
    if (state.paused !== false) return false;
    const id = typeof state.mediaId === "string" && VIDEO_ID.test(state.mediaId) ? state.mediaId : null;
    return Boolean(id) && id === watchId(state.trackUrl);
  }

  function showable(state) {
    return Boolean(state) && (Boolean(state.title) || warmTitleless(state));
  }

  /** Discord stamps floor(duration); compare media and clock in that same unit. */
  function durationUnit(value) {
    return typeof value === "number" && isFinite(value) ? Math.floor(value) : null;
  }

  /**
   * A read proves a total only when its playhead sits strictly inside it. At or
   * past the end there is no headroom: the sample is the repeat boundary, or a
   * clock-only read with no media behind it, and neither says anything about
   * how long the track really is.
   */
  function playheadInside(state, unit) {
    const position = state.position;
    return typeof position === "number" && isFinite(position) && position >= 0 && position < unit;
  }

  /**
   * A changed total is fresh only with an owned reset: a playhead at the start
   * of the track, or a coherent read whose source differs from the last
   * published sample's source. `sourceEvidence()` is non-null only when the
   * extractor picked a media element that agrees with the player-bar clock, so
   * it proves ownership; a bare `currentSrc` string does not. All else fails
   * closed.
   */
  function ownsFreshTiming(state, unit, mediaSource) {
    if (unit === null || unit === lastCredibleDuration) return false;
    const position = state.position;
    if (typeof position === "number" && isFinite(position) && position >= 0 && position <= FRESH_POSITION_SECONDS) return true;
    return Boolean(mediaSource) && (!lastSample || !lastSample.source || mediaSource !== lastSample.source);
  }

  /**
   * A backward seek the player announced, on the same track, total and
   * coherent source as the last published timed sample, is the loop itself —
   * not a new track's stale timing. It reopens a hold only with that full
   * match: an outgoing element or a different track fails identity, duration
   * or source, and a forward seek fails the playhead comparison. The playhead
   * baseline is the published sample, so a held read of the loop position
   * cannot hide the seek from the next event.
   */
  function loopReopensHold(state, identity, unit, mediaSource) {
    if (!loopSeekEvent || !pendingTiming || !lastTimed) return false;
    if (state.paused !== false) return false;
    if (identity !== pendingTiming.track || identity !== lastTimed.track) return false;
    if (unit === null || lastTimed.unit === null || unit !== lastTimed.unit) return false;
    if (!mediaSource || !lastTimed.source || mediaSource !== lastTimed.source) return false;
    const position = state.position;
    if (typeof position !== "number" || !isFinite(position) || position < 0 || position > unit) return false;
    return position < lastTimed.position - 1;
  }

  /**
   * A withheld read still publishes a card, so it must not strip the bar from a
   * track that already has a credited total: keep that total and walk the head
   * forward at the reported rate. A new identity gets nothing — a wrong total
   * is worse than a short gap. Junk rates count as 1x and the head stays
   * strictly inside the total so the repeat boundary still opens a fresh loop.
   */
  function holdTiming(state, identity) {
    if (lastTimed === null || lastTimed.unit === null || identity !== lastTimed.track) {
      state.duration = null;
      state.position = null;
      return;
    }
    state.duration = lastTimed.unit;
    let rate = state.playbackRate;
    if (!isFinite(rate) || rate <= 0) rate = 1;
    /** gone() clears lastSample but not lastTimed; the timed stamp is the fallback. */
    let baselineAt = lastSample ? lastSample.at : lastTimed.at;
    if (typeof baselineAt !== "number" || !isFinite(baselineAt)) baselineAt = Date.now();
    let predicted = lastTimed.position + ((Date.now() - baselineAt) / 1000) * rate;
    const ceiling = lastTimed.unit - 1;
    if (!isFinite(predicted) || predicted < 0) predicted = 0;
    if (predicted > ceiling) predicted = ceiling;
    state.position = predicted;
  }

  /** True only when the current read is the sample already published. */
  function unchanged(state) {
    if (!lastSample || state.title !== lastSample.title || state.paused !== lastSample.paused) return false;
    if (pendingTiming) {
      if (trackIdentity(state) !== pendingTiming.track) return false;
      const duration = durationUnit(state.duration);
      return duration === null || duration === pendingTiming.duration;
    }
    const hadPosition = lastSample.position !== null && lastSample.position !== undefined;
    const hasPosition = state.position !== null && state.position !== undefined;
    if (hadPosition !== hasPosition) return false;
    return sampleIdentity(state) === lastSample.identity;
  }

  function sourceNow() {
    try {
      return EXTRACT.sourceForLocation(location);
    } catch (_) {
      return null;
    }
  }

  function readState() {
    try {
      return EXTRACT.read(document, navigator, location);
    } catch (_) {
      return null;
    }
  }

  /**
   * The poll re-uses the last full read to skip the player-bar walk, so only a
   * coherent read may become that snapshot: the page URL's video and the
   * player-bar track link must name the same song. A read taken inside an SPA
   * handover names the new URL while the bar still shows the old song, and
   * caching it would make every later tick republish the old title for that
   * new video. An incoherent read clears the cache instead, so the next tick
   * pays one full read until the bar agrees.
   */
  function readFull() {
    const state = readState();
    const id = state && typeof state.mediaId === "string" ? state.mediaId : null;
    /**
     * A read whose title rests on document.title alone is not cacheable on a
     * matching id: the extractor synthesises that track link from the page
     * URL, so the match is the URL agreeing with itself, not the bar naming
     * the song. During an SPA handover it is the previous song's name, and a
     * cached copy would let the poll stamp live timing onto it after the real
     * bar has already published the new track.
     */
    const fallbackTitle = typeof EXTRACT.titleFallbackOf === "function" && EXTRACT.titleFallbackOf() === true;
    if (state && id && !fallbackTitle && watchId(state.trackUrl) === id) cachedTrack = { mediaId: id, state };
    else cachedTrack = null;
    return state;
  }

  function readTickState() {
    const id = watchId(href());
    if (!id || !cachedTrack || cachedTrack.mediaId !== id || typeof EXTRACT.readTiming !== "function") {
      return readFull();
    }
    const timing = EXTRACT.readTiming(document, navigator, location);
    if (!timing) return readFull();
    return { ...cachedTrack.state, ...timing };
  }

  function gone() {
    if (!enabled) return;
    if (!reported) {
      debugReport("no-track", "presence-gone");
      lastTitle = null;
      lastSample = null;
      lastCredibleDuration = null;
      return;
    }
    reported = false;
    lastTitle = null;
    lastSample = null;
    cachedTrack = null;
    /** Carry one guard across the blank page: a stale clock can survive it. */
    pendingTiming = { track: null, duration: lastCredibleDuration };
    send({ t: "presence-gone", source: SOURCE, scope: "tab" });
  }

  function report(state) {
    if (!enabled || orphaned) return;
    if (!showable(state)) {
      debugReport("no-track", "presence-state");
      gone();
      return;
    }
    const source = sourceNow();
    if (!source) {
      debugReport("no-track", "presence-state");
      gone();
      return;
    }

    /**
     * Identity can change before its timing does. A stale bar clock and a stale
     * media element can agree perfectly on the previous song, so agreement is
     * not freshness. Publish a changed total only with an owned reset: a
     * near-zero playhead or a coherent source new to the last sample.
     * A new source at the old total stays blocked. A mid-song total under the
     * same source cannot be told apart from ingested stale timing, so it fails
     * closed at the incoming total until a different owned total arrives. Wall
     * time alone never releases a hold.
     */
    const rawDuration = state.duration;
    const videoIdentity = trackIdentity(state);
    const titleIdentity = JSON.stringify([
      state.title || null,
      state.channel || null,
      state.trackUrl || null,
      videoIdentity
    ]);
    const mediaSource = sourceEvidence();
    const rawUnit = durationUnit(rawDuration);
    const credible = rawUnit !== null ? rawUnit : lastCredibleDuration;
    const owned = ownsFreshTiming(state, rawUnit, mediaSource);
    const position = state.position;
    const nearZero =
      typeof position === "number" && isFinite(position) && position >= 0 && position <= FRESH_POSITION_SECONDS;
    const changedTotal =
      Boolean(lastTimed) && lastTimed.unit !== null && rawUnit !== null && rawUnit !== lastTimed.unit;
    /** A title source swap is the same song only while its total does not move. */
    const titleDrift =
      Boolean(lastTimed) && videoIdentity === lastTimed.video && lastTimed.title !== state.title;
    const identity = titleDrift && changedTotal && !nearZero ? titleIdentity : videoIdentity;
    if (!lastSample && pendingTiming && pendingTiming.track === null) {
      pendingTiming.track = identity;
    }
    if (lastSample && identity !== lastSample.track) {
      pendingTiming = owned ? null : { track: identity, duration: credible };
    } else if (pendingTiming && identity !== pendingTiming.track) {
      pendingTiming = null;
    }
    if (pendingTiming && loopReopensHold(state, identity, rawUnit, mediaSource)) {
      pendingTiming = null;
    }
    /**
     * A natural end-of-track auto-advance can swap the identity while the
     * player bar still shows its own collapsed elapsed pair ("0:00 / 0:02")
     * and the media element has no duration, so the extractor falls back to
     * the bar clock. That clock-only total is implausibly short for a track
     * that follows a credited one and proves nothing about the new track:
     * withhold its timing and keep `lastCredibleDuration`. It arms no new
     * hold, so the real total publishes as soon as a coherent read arrives.
     * The same-track guard below cannot see this: the new identity is already
     * the published sample, and only `lastTimed` still names the old track.
     */
    let pendingHold = false;
    const clockOnlyHandover =
      Boolean(lastTimed) &&
      identity !== lastTimed.track &&
      !mediaSource &&
      lastCredibleDuration !== null &&
      rawUnit !== null &&
      rawUnit < MIN_HANDOVER_TOTAL_SECONDS &&
      rawUnit < lastCredibleDuration;
    /** Same track keeps the bar; a new one stays unpaired until it proves a total. */
    if (clockOnlyHandover) pendingHold = true;
    /**
     * A same-track total never replaces the credited one by shrinking. The
     * player bar can collapse to its own elapsed pair ("0:02 / 0:02") at a
     * repeat boundary while the element's duration is momentarily gone, and the
     * extractor then falls back to that clock. Such a read has no headroom to
     * prove a total, so hold its timing and keep `lastCredibleDuration`. No
     * hold is armed here: a `pendingTiming` at the collapsed total would also
     * reject the real total when it returns (`sampleUnit === pendingTiming.duration`).
     */
    const collapsedShrink =
      Boolean(lastSample) &&
      identity === lastSample.track &&
      lastCredibleDuration !== null &&
      rawUnit !== null &&
      rawUnit < lastCredibleDuration &&
      !playheadInside(state, rawUnit);
    /** A collapse is a hold on the current track, not a new total. */
    if (collapsedShrink) pendingHold = true;
    /**
     * A layout swap can change which clock supplies the total mid-song. A
     * changed total is owned only by a fresh play at the start, never by a
     * stale bar, a DASH growth or a reused element. A stale bar can still name
     * the outgoing song after the media element has moved on, so a changed
     * total at a mid-song head cannot be credited: withhold all timing until
     * a coherent near-zero read proves ownership of the new total.
     */
    const sameTrackChangedTotal =
      Boolean(lastTimed) && identity === lastTimed.track && changedTotal && !nearZero;
    if (sameTrackChangedTotal) pendingHold = true;
    if (pendingTiming) {
      /** An earlier hold already withheld this read, as the old null-and-fall-through did. */
      const sampleUnit = pendingHold ? null : durationUnit(state.duration);
      /**
       * Releasing a hold needs ownership, not just a changed total. A new
       * identity may reuse the previous media element, so a coherent total
       * that differs from both the held and the credited total is enough there.
       * A hold on the same track is different: a blank page or an incoherent
       * read can leave the last sample source-less, so compare against the
       * last published timed sample, never the withheld one. Under that same
       * source a changed total is outgoing timing and stays held.
       */
      const sameTrackHold = Boolean(lastTimed) && identity === lastTimed.track;
      const baselineSource = sameTrackHold ? lastTimed.source : lastSample && lastSample.source;
      const newSource = Boolean(mediaSource) && (!baselineSource || mediaSource !== baselineSource);
      const newIdentityOwns = Boolean(mediaSource) && !sameTrackHold && clockAgreement();
      if (
        sampleUnit === null ||
        sampleUnit === pendingTiming.duration ||
        sampleUnit === lastCredibleDuration ||
        (!nearZero && !newSource && !newIdentityOwns)
      ) {
        pendingHold = true;
      } else {
        pendingTiming = null;
      }
    }
    if (sameTrackChangedTotal) {
      /** The credited total may belong to a different song behind a stale link. */
      state.duration = null;
      state.position = null;
    } else {
      /** One publish decision for every withheld read; credit stays untouched. */
      if (pendingHold) holdTiming(state, identity);
      /** A withheld read never becomes the credited duration baseline. */
      if (!pendingHold && state.duration !== null && credible !== null) lastCredibleDuration = credible;
    }

    state.at = Date.now();
    lastSource = source;
    lastTitle = state.title;
    lastSample = {
      title: state.title,
      paused: state.paused,
      position: state.position,
      duration: state.duration,
      rawDuration: rawDuration,
      source: mediaSource,
      track: identity,
      identity: sampleIdentity(state),
      at: state.at
    };
    if (state.duration !== null && typeof state.position === "number" && isFinite(state.position)) {
      lastTimed = {
        track: identity,
        video: videoIdentity,
        title: state.title,
        unit: durationUnit(state.duration),
        source: mediaSource,
        position: state.position,
        at: state.at
      };
    }
    reported = send({ t: "presence-state", source: SOURCE, state: state });
    lastMeta = metadataIdentity(state);
    if (pendingHold) debugReport("hold", "presence-state");
  }

  function reportNow() {
    if (!enabledKnown || !enabled || orphaned) return;
    report(readFull());
  }

  /**
   * For the paths that re-read on an event rather than on a change - an SPA
   * settle, a page-data event, a visibility flip. The same sample published
   * twice is a duplicate frame on the shared budget, and its newer stamp moves
   * the card's anchor, so it is skipped. A boot, a fresh enable and a pageshow
   * keep reportNow: the worker may hold no entry for this tab at all.
   */
  function reportIfChanged() {
    if (!enabledKnown || !enabled || orphaned) return;
    const state = readFull();
    if (!showable(state)) {
      gone();
      return;
    }
    if (reported && unchanged(state) && metadataIdentity(state) === lastMeta && !pausedSeek(state)) return;
    report(state);
  }

  /**
   * The card-visible metadata, apart from the sample: a page-data event often
   * only fills the artist, the album or the art while title and timing are
   * unchanged. That is a change on the wire, so it is compared on its own.
   */
  function metadataIdentity(state) {
    return JSON.stringify([
      state.channel || null,
      state.album || null,
      state.views || null,
      state.artworkUrl || null,
      state.artistUrl || null,
      state.albumUrl || null
    ]);
  }

  /**
   * A media event can fire for the next track before the player bar swaps its
   * title. The event's own report still goes out — a pause, seek or rate change
   * must not wait — so one short re-read closes the gap to the poll. A re-read
   * that still shows the same title and playback state is a duplicate and stays
   * silent: publishing it would spend a send on an unchanged card.
   */
  function armStaleReRead() {
    if (staleTimer !== null) clearTimeout(staleTimer);
    staleTimer = setTimeout(function () {
      staleTimer = null;
      if (!enabled) return;
      const state = readState();
      if (!showable(state)) {
        gone();
        return;
      }
      if (unchanged(state)) return;
      report(state);
    }, SPA_SETTLE_MS);
  }

  /** A new URL is a new page: a non-watch URL clears the tab immediately. */
  function checkUrl() {
    const current = href();
    if (current === lastHref) return;
    lastHref = current;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (staleTimer !== null) {
      clearTimeout(staleTimer);
      staleTimer = null;
    }
    if (!readState()) {
      gone();
      return;
    }
    settleTimer = setTimeout(function () {
      settleTimer = null;
      reportIfChanged();
    }, SPA_SETTLE_MS);
  }

  function onSpaNavigation() {
    checkUrl();
    if (settleTimer === null) reportIfChanged();
  }

  function onMediaEvent(event) {
    if (orphaned) return;
    const target = event && event.target;
    const tag = String(target && target.tagName || "").toUpperCase();
    if (tag !== "VIDEO" && tag !== "AUDIO") return;
    const state = readState();
    if (enabled && state && (!state.title || state.title === lastTitle)) armStaleReRead();
    loopSeekEvent = event && (event.type === "seeking" || event.type === "seeked");
    report(state);
    loopSeekEvent = false;
  }

  /**
   * A hidden tab can restart the same track at the end of a loop without any
   * of MEDIA_EVENTS, while Chrome throttles the poll to a crawl. `timeupdate`
   * still fires, so a playhead that jumps back by more than a second against
   * the last published one is the cheap backward-jump detector: report it so
   * the worker re-anchors the card instead of counting on from the old play.
   * Steady and forward updates are silent — `timeupdate` runs about 4 Hz and
   * must not become a send stream. The baseline is the last published timed
   * playhead, falling back to the last published sample when timing was
   * withheld; once a seek or loop report has published, its updated playhead
   * is the baseline and the same jump cannot send twice.
   */
  function onTimeUpdate(event) {
    if (orphaned) return;
    const target = event && event.target;
    const tag = String(target && target.tagName || "").toUpperCase();
    if (tag !== "VIDEO" && tag !== "AUDIO") return;
    let baseline = null;
    if (lastTimed && typeof lastTimed.position === "number" && isFinite(lastTimed.position)) {
      baseline = lastTimed.position;
    } else if (lastSample && typeof lastSample.position === "number" && isFinite(lastSample.position)) {
      baseline = lastSample.position;
    }
    if (baseline === null) return;
    /**
     * Cheap gate: timeupdate runs about 4 Hz and a full read walks the
     * player bar, so a steady or forward playhead must cost nothing. Only a
     * target playhead itself behind the baseline can be the swallowed loop;
     * the document-level read below still decides, and never a report.
     */
    const ownPosition = target.currentTime;
    if (typeof ownPosition === "number" && isFinite(ownPosition) && ownPosition >= baseline - 1) return;
    const state = readState();
    if (!enabled || !showable(state)) return;
    const position = state.position;
    if (typeof position !== "number" || !isFinite(position)) return;
    if (position >= baseline - 1) return;
    report(state);
  }

  /**
   * The poll's own check on the player: if playback is running, the anchored
   * position predicts where the live one should be. A position far from that
   * prediction is a seek, a rate change or a swallowed event, so report it and
   * re-anchor. Rounding keeps a steady playback well inside the threshold.
   *
   * The prediction runs at the reported `playbackRate`, so a non-1x playback is
   * not drift by design; anything that is not a finite positive rate counts as
   * 1x. A position that has not moved at all is a stalled buffer, not a seek:
   * reporting it would re-anchor every tick and spend the worker's send budget
   * on silence. A seek still moves the position, so it still reports.
   */
  /**
   * A paused tab's playhead still moves on a scrub whose seeked event was
   * swallowed. It costs no read: the state is already in hand, and only a
   * moved position under the same paused sample qualifies.
   */
  function pausedSeek(state) {
    const last = lastSample;
    if (!last || last.paused !== true || state.paused !== true) return false;
    if (typeof state.position !== "number" || !isFinite(state.position)) return false;
    if (typeof last.position !== "number" || !isFinite(last.position)) return false;
    return Math.abs(state.position - last.position) > 1;
  }

  function drifted(state) {
    const last = lastSample;
    if (!last || last.paused || state.paused) return false;
    const live = state.position;
    if (typeof live !== "number" || typeof last.position !== "number") return false;
    if (!isFinite(live) || !isFinite(last.position)) return false;
    if (live === last.position) return false;
    let rate = state.playbackRate;
    if (!isFinite(rate) || rate <= 0) rate = 1;
    const expected = last.position + ((Date.now() - last.at) / 1000) * rate;
    return Math.abs(live - expected) > DRIFT_SECONDS;
  }

  /**
   * A running playback at a rate Discord cannot represent: the card counts
   * elapsed seconds in wall time, so at 1.5x it falls behind half a second per
   * second and no RPC field can correct it. Every tick re-anchors it, which is
   * the only way the timer stays with the track. A paused tab, a position that
   * has not moved and a junk rate are all silence: they are not a rate gap, and
   * reporting them would spend the worker's send budget for nothing.
   */
  function reanchorDue(state) {
    if (Date.now() - lastReanchorAt < RATE_INTERVAL_MS) return false;
    const last = lastSample;
    if (!last || last.paused || state.paused) return false;
    if (typeof state.position !== "number" || typeof last.position !== "number") return false;
    if (!isFinite(state.position) || !isFinite(last.position)) return false;
    if (state.position === last.position) return false;
    const rate = state.playbackRate;
    if (typeof rate !== "number" || !isFinite(rate)) return false;
    return Math.abs(rate - 1) > RATE_EPSILON;
  }

  function startPoll() {
    if (!enabledKnown || !enabled || pollTimer !== null) return;
    pollTimer = setInterval(tick, POLL_MS);
  }

  function stopPoll() {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  /**
   * The switch is the master gate: off stops the poll and drops every report,
   * on re-arms the poll and publishes the current state at once so the card
   * fills in without waiting for a tick or a media event.
   */
  function setEnabled(next) {
    const value = next !== false;
    if (value === enabled) return;
    enabled = value;
    if (!enabled) {
      stopPoll();
      return;
    }
    bootReported = true;
    startPoll();
    reportNow();
  }

  /** Read the stored switch once and follow it from then on. */
  function watchEnabled() {
    try {
      if (!chrome.storage || !chrome.storage.local) {
        enabledKnown = true;
        setEnabled(true);
        return;
      }
      chrome.storage.local.get([ENABLED_KEY], function (stored) {
        enabledKnown = true;
        setEnabled(!stored || !stored.enabled || stored.enabled["youtube-music"] !== false);
      });
      if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
        chrome.storage.onChanged.addListener(function (changes, area) {
          if (area !== "local" || !changes || !changes.enabled) return;
          enabledKnown = true;
          const map = changes.enabled.newValue;
          setEnabled(!map || map["youtube-music"] !== false);
        });
      }
    } catch (_) {
      enabledKnown = true;
      setEnabled(true);
    }
  }

  function tick() {
    if (!enabled || orphaned) return;
    checkUrl();
    const state = readTickState();
    if (!showable(state)) {
      gone();
      return;
    }
    if (!reported || !unchanged(state)) {
      report(state);
      return;
    }
    if (pausedSeek(state)) {
      report(state);
      return;
    }
    if (drifted(state)) report(state);
    else if (reanchorDue(state)) {
      lastReanchorAt = Date.now();
      report(state);
    }
  }

  for (let i = 0; i < MEDIA_EVENTS.length; i += 1) {
    document.addEventListener(MEDIA_EVENTS[i], onMediaEvent, true);
  }

  document.addEventListener("yt-navigate-finish", onSpaNavigation);
  document.addEventListener("yt-page-data-updated", onSpaNavigation);
  document.addEventListener("visibilitychange", reportIfChanged);
  document.addEventListener("timeupdate", onTimeUpdate, true);

  window.addEventListener("popstate", onSpaNavigation);
  window.addEventListener("pagehide", function () {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (staleTimer !== null) {
      clearTimeout(staleTimer);
      staleTimer = null;
    }
    gone();
  });
  window.addEventListener("pageshow", function () {
    lastHref = href();
    reportNow();
  });

  watchDebug();
  watchEnabled();
  startPoll();

  function initialReport() {
    if (!enabledKnown || !enabled || bootReported) return;
    bootReported = true;
    reportNow();
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    initialReport();
  } else {
    document.addEventListener("DOMContentLoaded", initialReport, { once: true });
  }
})();
