(function () {
  "use strict";

  const EXTRACT = globalThis.CrunchyrollExtract;
  if (!EXTRACT || typeof EXTRACT.extract !== "function") return;

  const MEDIA_EVENTS = [
    "loadedmetadata",
    "play",
    "pause",
    "seeked",
    "ended",
    "ratechange"
  ];
  const URL_POLL_MS = 1000;
  const DEBUG_KEY = "debugTiming";
  const SPA_SETTLE_MS = 300;
  const KEEPALIVE_MS = 30000;
  const RATE_CADENCE_MS = 2500;
  const RATE_EPSILON = 0.01;

  let lastHref = location.href;
  let lastInformative = false;
  let lastVideo = null;
  let lastReportAt = 0;
  let settleTimer = null;
  let pollTimer = null;
  let enabled = false;
  let enabledKnown = false;
  let debugTiming = false;
  let bootReported = false;
  let orphaned = false;
  let observer = null;
  let observerFlushTimer = null;
  try {
    chrome.storage?.local?.get?.(["enabled"], (stored) => {
      enabledKnown = true;
      setEnabled(!stored || !stored.enabled || stored.enabled["crunchy"] !== false);
    });
  } catch {
    enabledKnown = true;
    setEnabled(true);
  }
  try {
    chrome.storage?.onChanged?.addListener?.((changes, area) => {
      if (area === "local" && changes && changes.enabled) {
        const map = changes.enabled.newValue;
        setEnabled(!map || map["crunchy"] !== false);
      }
    });
  } catch {
  }

  watchDebug();

  function startPoll() {
    if (orphaned || !enabledKnown || !enabled || pollTimer !== null) return;
    pollTimer = setInterval(tick, URL_POLL_MS);
  }

  function stopPoll() {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function stopObserver() {
    if (observerFlushTimer !== null) {
      clearTimeout(observerFlushTimer);
      observerFlushTimer = null;
    }
    if (observer) {
      try {
        observer.disconnect();
      } catch {
      }
      observer = null;
    }
  }

  function setEnabled(next) {
    if (orphaned) return;
    const value = next !== false;
    if (value === enabled) return;
    enabled = value;
    if (!enabled) {
      stopPoll();
      return;
    }
    bootReported = true;
    report(false);
    startPoll();
  }

  function debugReport(result, cmd) {
    if (!debugTiming || orphaned) return;
    try {
      chrome.runtime.sendMessage({
        t: "presence-debug-report",
        entry: { ts: Date.now(), hop: "content.report", cmd, ok: result === "sent", result },
      }, () => void chrome.runtime.lastError);
    } catch (error) {
      noteSendFailure(error);
    }
  }

  function watchDebug() {
    try {
      chrome.storage?.local?.get?.([DEBUG_KEY], (stored) => {
        debugTiming = Boolean(stored && stored[DEBUG_KEY] === true);
      });
      chrome.storage?.onChanged?.addListener?.((changes, area) => {
        if (area === "local" && changes && changes[DEBUG_KEY]) {
          debugTiming = changes[DEBUG_KEY].newValue === true;
        }
      });
    } catch {
    }
  }

  function noteSendFailure(error) {
    let runtimeId = null;
    try {
      runtimeId = chrome.runtime ? chrome.runtime.id : null;
    } catch {
      runtimeId = null;
    }
    const text = String((error && error.message) || error);
    if (typeof runtimeId === "string" && runtimeId && !/context invalidated/i.test(text)) return;
    orphaned = true;
    stopPoll();
    stopObserver();
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  function send(message) {
    if (orphaned) return false;
    debugReport("sent", message && message.t);
    if (orphaned) return false;
    try {
      chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError);
      return true;
    } catch (error) {
      noteSendFailure(error);
      return false;
    }
  }

  function extract() {
    try {
      return EXTRACT.extract(document, navigator);
    } catch {
      return null;
    }
  }

  function informative(state) {
    if (!state) return false;
    if (state.hasVideo) return true;
    return Boolean(
      state.series ||
        state.episodeTitle ||
        state.artworkUrl ||
        state.seasonNumber !== null ||
        state.episodeNumber !== null
    );
  }

  function cadenceFor(video) {
    if (!video || video.paused !== false) return KEEPALIVE_MS;
    const rate = Number(video.playbackRate);
    return Number.isFinite(rate) && Math.abs(rate - 1) >= RATE_EPSILON
      ? RATE_CADENCE_MS
      : KEEPALIVE_MS;
  }

  function report(isKeepalive = false) {
    if (!enabled || orphaned || settleTimer !== null) return;
    const state = extract();
    if (!informative(state)) {
      debugReport("no-track", "presence-state");
      if (lastInformative) {
        lastInformative = false;
        lastVideo = null;
        send({ t: "presence-gone", source: "crunchy" });
      }
      return;
    }
    lastInformative = true;
    lastVideo = document.querySelector("video");
    lastReportAt = Date.now();
    const payload = Object.assign(
      { visible: document.visibilityState !== "hidden" },
      state,
      isKeepalive ? { keepalive: true } : null
    );
    send({ t: "presence-state", source: "crunchy", state: payload });
  }

  function onMediaEvent(event) {
    if (!enabled || orphaned) return;
    const target = event.target;
    if (!target || target.tagName !== "VIDEO") return;
    report(false);
  }

  MEDIA_EVENTS.forEach((name) => {
    document.addEventListener(name, onMediaEvent, true);
  });

  document.addEventListener("visibilitychange", () => {
    if (!enabled || orphaned) return;
    report(false);
  });

  window.addEventListener("popstate", () => {
    if (orphaned) return;
    lastHref = "";
    checkUrl();
  });

  window.addEventListener("hashchange", () => {
    if (orphaned) return;
    lastHref = "";
    checkUrl();
  });

  window.addEventListener("pagehide", () => {
    if (orphaned) return;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    let isTop = false;
    try {
      isTop = window.top === window;
    } catch {
    }
    send({ t: "presence-gone", source: "crunchy", scope: isTop ? "tab" : "frame" });
  });

  window.addEventListener("pageshow", () => {
    if (orphaned) return;
    lastHref = location.href;
    if (!enabledKnown || !enabled) return;
    report(false);
    startPoll();
  });

  function checkUrl() {
    if (orphaned || location.href === lastHref) return false;
    lastHref = location.href;
    lastInformative = false;
    send({ t: "presence-gone", source: "crunchy", scope: "frame" });
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (!enabled) return;
      report(false);
    }, SPA_SETTLE_MS);
    return true;
  }

  startPoll();

  function tick() {
    if (!enabled || orphaned) return;
    checkUrl();
    const video = document.querySelector("video");
    if (video && video !== lastVideo) report(false);
    if (video && Date.now() - lastReportAt >= cadenceFor(video)) report(true);
  }

  const OBSERVER_FLUSH_MS = 250;
  try {
    const target =
      document.querySelector("#player-container") || document.documentElement || document;
    let scheduled = false;
    const flush = () => {
      scheduled = false;
      observerFlushTimer = null;
      if (!enabled || orphaned) return;
      checkUrl();
      const video = document.querySelector("video");
      if (video) {
        startPoll();
        if (video !== lastVideo) report(false);
      }
    };
    const schedule = () => {
      if (orphaned || scheduled) return;
      scheduled = true;
      observerFlushTimer = setTimeout(flush, OBSERVER_FLUSH_MS);
    };
    observer = new MutationObserver(schedule);
    if (target && typeof observer.observe === "function") {
      observer.observe(target, { childList: true, subtree: true });
    } else {
      observer = null;
    }
    if (orphaned) stopObserver();
  } catch {
  }

  function initialReport() {
    if (!enabledKnown || !enabled || orphaned || bootReported) return;
    bootReported = true;
    report();
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    initialReport();
  } else {
    document.addEventListener("DOMContentLoaded", initialReport, { once: true });
  }
})();
