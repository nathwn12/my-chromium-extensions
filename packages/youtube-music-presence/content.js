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
  const DRIFT_SECONDS = 2.5;
  const RATE_EPSILON = 0.01;
  const SPA_SETTLE_MS = 250;
  const FRESH_POSITION_SECONDS = 2;
  const MIN_HANDOVER_TOTAL_SECONDS = 10;
  const MUTATION_MIN_GAP_MS = 150;

  let lastHref = href();
  let lastSource = null;
  let lastTitle = null;
  let lastSample = null;
  let lastCredibleDuration = null;
  let pendingTiming = null;
  let lastTimed = null;
  let loopSeekEvent = false;
  let reported = false;
  let settleTimer = null;
  let staleTimer = null;
  let pollTimer = null;
  let playerObserver = null;
  let observedBar = null;
  let mutationFrame = null;
  let mutationTimer = null;
  let lastMutationTickAt = 0;
  let enabled = true;

  function href() {
    try {
      return location && typeof location.href === "string" ? location.href : "";
    } catch (_) {
      return "";
    }
  }

  function send(message) {
    try {
      chrome.runtime.sendMessage(message, function () {
        void chrome.runtime.lastError;
      });
    } catch (_) {
    }
  }

  function trackIdentity(state) {
    return JSON.stringify([
      state.title || null,
      state.channel || null,
      state.trackUrl || null,
      state.mediaId || null
    ]);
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

  function durationUnit(value) {
    return typeof value === "number" && isFinite(value) ? Math.floor(value) : null;
  }

  function playheadInside(state, unit) {
    const position = state.position;
    return typeof position === "number" && isFinite(position) && position >= 0 && position < unit;
  }

  function ownsFreshTiming(state, unit, mediaSource) {
    if (unit === null || unit === lastCredibleDuration) return false;
    const position = state.position;
    if (typeof position === "number" && isFinite(position) && position >= 0 && position <= FRESH_POSITION_SECONDS) return true;
    return Boolean(mediaSource) && (!lastSample || !lastSample.source || mediaSource !== lastSample.source);
  }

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

  function holdTiming(state, identity) {
    if (!lastTimed || lastTimed.unit === null || identity !== lastTimed.track) {
      state.duration = null;
      state.position = null;
      return;
    }
    state.duration = lastTimed.unit;
    let rate = state.playbackRate;
    if (!isFinite(rate) || rate <= 0) rate = 1;
    let baselineAt = lastSample ? lastSample.at : lastTimed.at;
    if (typeof baselineAt !== "number" || !isFinite(baselineAt)) baselineAt = Date.now();
    let predicted = lastTimed.position + ((Date.now() - baselineAt) / 1000) * rate;
    const ceiling = lastTimed.unit - 1;
    if (!isFinite(predicted) || predicted < 0) predicted = 0;
    if (predicted > ceiling) predicted = ceiling;
    state.position = predicted;
  }

  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  function watchId(raw) {
    if (typeof raw !== "string") return null;
    const match = /^https:\/\/music\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})(?:[&#]|$)/.exec(raw);
    return match ? match[1] : null;
  }

  function warmTitleless(state) {
    if (!state || state.title) return false;
    if (state.paused !== false) return false;
    const id = typeof state.mediaId === "string" && VIDEO_ID.test(state.mediaId) ? state.mediaId : null;
    return Boolean(id) && id === watchId(state.trackUrl);
  }

  function showable(state) {
    return Boolean(state) && (Boolean(state.title) || warmTitleless(state));
  }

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

  function gone() {
    if (!enabled) return;
    if (!reported) {
      lastTitle = null;
      lastSample = null;
      lastCredibleDuration = null;
      return;
    }
    reported = false;
    lastTitle = null;
    lastSample = null;
    pendingTiming = { track: null, duration: lastCredibleDuration };
    send({ t: "ytmp-gone", source: sourceNow() || lastSource, scope: "tab" });
  }

  function report(state) {
    if (!enabled) return;
    if (!showable(state)) {
      gone();
      return;
    }
    const source = sourceNow();
    if (!source) {
      gone();
      return;
    }

    const rawDuration = state.duration;
    const identity = trackIdentity(state);
    const mediaSource = sourceEvidence();
    const rawUnit = durationUnit(rawDuration);
    const credible = rawUnit !== null ? rawUnit : lastCredibleDuration;
    const owned = ownsFreshTiming(state, rawUnit, mediaSource);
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
    const clockOnlyHandover =
      Boolean(lastTimed) &&
      identity !== lastTimed.track &&
      !mediaSource &&
      lastCredibleDuration !== null &&
      rawUnit !== null &&
      rawUnit < MIN_HANDOVER_TOTAL_SECONDS &&
      rawUnit < lastCredibleDuration;
    let pendingHold = false;
    if (clockOnlyHandover) pendingHold = true;
    const collapsedShrink =
      Boolean(lastSample) &&
      identity === lastSample.track &&
      lastCredibleDuration !== null &&
      rawUnit !== null &&
      rawUnit < lastCredibleDuration &&
      !playheadInside(state, rawUnit);
    if (collapsedShrink) pendingHold = true;
    if (pendingTiming) {
      const sampleUnit = pendingHold ? null : durationUnit(state.duration);
      const sameTrackHold = Boolean(lastTimed) && identity === lastTimed.track;
      const baselineSource = sameTrackHold ? lastTimed.source : lastSample && lastSample.source;
      const position = state.position;
      const nearZero =
        typeof position === "number" && isFinite(position) && position >= 0 &&
        position <= FRESH_POSITION_SECONDS;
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
    if (pendingHold) holdTiming(state, identity);
    if (!pendingHold && state.duration !== null && credible !== null) lastCredibleDuration = credible;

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
        unit: durationUnit(state.duration),
        source: mediaSource,
        position: state.position,
        at: state.at
      };
    }
    reported = true;
    send({ t: "ytmp-state", source: source, state: state });
  }

  function reportNow() {
    if (!enabled) return;
    report(readState());
  }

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
      reportNow();
    }, SPA_SETTLE_MS);
  }

  function onSpaNavigation() {
    checkUrl();
    watchPlayerBar();
    if (settleTimer === null) reportNow();
  }

  function onMediaEvent(event) {
    const target = event && event.target;
    const tag = String(target && target.tagName || "").toUpperCase();
    if (tag !== "VIDEO" && tag !== "AUDIO") return;
    const state = readState();
    if (enabled && state && (!state.title || state.title === lastTitle)) armStaleReRead();
    loopSeekEvent = event && (event.type === "seeking" || event.type === "seeked");
    report(state);
    loopSeekEvent = false;
  }

  function onTimeUpdate(event) {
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
    const state = readState();
    if (!enabled || !state || !state.title) return;
    const position = state.position;
    if (typeof position !== "number" || !isFinite(position)) return;
    if (position >= baseline - 1) return;
    report(state);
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

  function reanchorDue(state) {
    const last = lastSample;
    if (!last || last.paused || state.paused) return false;
    if (typeof state.position !== "number" || typeof last.position !== "number") return false;
    if (!isFinite(state.position) || !isFinite(last.position)) return false;
    if (state.position === last.position) return false;
    const rate = state.playbackRate;
    if (typeof rate !== "number" || !isFinite(rate)) return false;
    return Math.abs(rate - 1) > RATE_EPSILON;
  }

  function runMutationTick() {
    mutationTimer = null;
    lastMutationTickAt = Date.now();
    tick();
  }

  function scheduleMutationTick() {
    if (mutationTimer !== null) return;
    const wait = Math.max(0, MUTATION_MIN_GAP_MS - (Date.now() - lastMutationTickAt));
    mutationTimer = setTimeout(runMutationTick, wait);
  }

  function watchPlayerBar() {
    if (!enabled || typeof MutationObserver !== "function") return;
    const bar = document.querySelector("ytmusic-player-bar");
    if (!bar || bar === observedBar) return;
    if (playerObserver) playerObserver.disconnect();
    observedBar = bar;
    playerObserver = new MutationObserver(scheduleMutationTick);
    playerObserver.observe(bar, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href", "title", "aria-label"]
    });
  }

  function stopPlayerObserver() {
    if (playerObserver) playerObserver.disconnect();
    playerObserver = null;
    observedBar = null;
    if (mutationFrame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(mutationFrame);
    mutationFrame = null;
    if (mutationTimer !== null) {
      clearTimeout(mutationTimer);
      mutationTimer = null;
    }
  }

  function startPoll() {
    if (!enabled || pollTimer !== null) return;
    pollTimer = setInterval(tick, POLL_MS);
  }

  function stopPoll() {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function setEnabled(next) {
    const value = next !== false;
    if (value === enabled) return;
    enabled = value;
    if (!enabled) {
      stopPoll();
      stopPlayerObserver();
      return;
    }
    startPoll();
    watchPlayerBar();
    reportNow();
  }

  function watchEnabled() {
    try {
      if (!chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.get([ENABLED_KEY], function (stored) {
        if (stored && stored.enabled === false) setEnabled(false);
      });
      if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
        chrome.storage.onChanged.addListener(function (changes, area) {
          if (area !== "local" || !changes || !changes.enabled) return;
          setEnabled(changes.enabled.newValue !== false);
        });
      }
    } catch (_) {
    }
  }

  function tick() {
    if (!enabled) return;
    checkUrl();
    watchPlayerBar();
    const state = readState();
    if (!showable(state)) {
      gone();
      return;
    }
    if (!reported || !unchanged(state)) {
      report(state);
      return;
    }
    if (drifted(state) || reanchorDue(state)) report(state);
  }

  for (let i = 0; i < MEDIA_EVENTS.length; i += 1) {
    document.addEventListener(MEDIA_EVENTS[i], onMediaEvent, true);
  }

  document.addEventListener("yt-navigate-finish", onSpaNavigation);
  document.addEventListener("yt-page-data-updated", onSpaNavigation);
  document.addEventListener("visibilitychange", reportNow);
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

  watchEnabled();
  startPoll();

  function startReporting() {
    watchPlayerBar();
    reportNow();
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    startReporting();
  } else {
    document.addEventListener("DOMContentLoaded", startReporting, { once: true });
  }
})();
