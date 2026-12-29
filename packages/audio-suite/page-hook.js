(() => {
  if (typeof AudioNode !== 'undefined' && AudioNode.prototype
    && /** @type {any} */ (AudioNode.prototype).__tnConnect) {
    return;
  }

  const WORKLET_ATTR = 'data-tn-worklet-url';
  const WORKLET_SUFFIX = '/audio/normalizer-worklet.js';
  const NAV_CHANNEL = 'tab-normalizer-v5';
  const NAV_SIGNAL = 'tn-spa-navigation';
  const DEBUG_SIGNAL = 'tn-debug-event';
  const METER_SIGNAL = 'tn-control-meter';
  const RECOVERY_BURST_MS = 250;
  const RECOVERY_BURST_COUNT = 6;
  const HOOK_GUARD_TIMEOUT_MS = 1500;
  const RESUME_TIMEOUT_MS = 400;
  const BYPASS_RAMP_MS = 30;
  const INTERRUPTED_ERROR = 'Audio context interrupted. Resume playback to restore audio.';
  /** @type {Array<{ target: any, type: string, fn: any, options: any, keepOnStop?: boolean }>} */
  let trackedListeners = [];
  /** @type {Set<any>} */
  const trackedTimers = new Set();

  function trackListener(target, type, fn, options, keepOnStop) {
    if (!target || typeof target.addEventListener !== 'function') return false;
    try {
      target.addEventListener(type, fn, options);
    } catch {
      return false;
    }
    trackedListeners.push({ target, type, fn, options, keepOnStop: keepOnStop === true });
    return true;
  }

  /** @param {((entry: { target: any, type: string, fn: any, options: any, keepOnStop?: boolean }) => boolean) | undefined} [keep] */
  function untrackListeners(keep) {
    const survivors = [];
    for (const entry of trackedListeners) {
      if (keep && keep(entry)) {
        survivors.push(entry);
        continue;
      }
      try {
        entry.target.removeEventListener(entry.type, entry.fn, entry.options);
      } catch {}
    }
    trackedListeners = survivors;
  }

  function trackTimeout(fn, ms) {
    let id = 0;
    id = setTimeout(() => {
      trackedTimers.delete(id);
      try {
        fn();
      } catch {}
    }, ms);
    trackedTimers.add(id);
    return id;
  }

  function untrackTimeout(id) {
    if (id === null || id === undefined) return;
    trackedTimers.delete(id);
    try {
      clearTimeout(id);
    } catch {}
  }

  function untrackListener(target, type, fn, options) {
    untrackListeners((entry) => !(entry.target === target
      && entry.type === type && entry.fn === fn && entry.options === options));
    trackedElementListeners = trackedElementListeners.filter((entry) => {
      if (entry.el !== target || entry.type !== type || entry.fn !== fn) return true;
      try {
        entry.el.removeEventListener(entry.type, entry.fn);
      } catch {}
      return false;
    });
  }

  function untrackAllTimers() {
    for (const id of Array.from(trackedTimers)) {
      try {
        clearTimeout(id);
      } catch {}
    }
    trackedTimers.clear();
  }

  /**
   * Per-element listeners, tracked for the same reason: STOP detaches every
   * one of them and clears the `__tnProgramWatched` latch so a later START
   * re-arms the element instead of finding a stale guard.
   * @type {Array<{ el: any, type: string, fn: any }>}
   */
  let trackedElementListeners = [];

  function trackElementListener(el, type, fn) {
    if (!el || typeof el.addEventListener !== 'function') return;
    try {
      el.addEventListener(type, fn);
    } catch {
      return;
    }
    trackedElementListeners.push({ el, type, fn });
  }

  function teardownElementListeners() {
    for (const entry of trackedElementListeners) {
      try {
        entry.el.removeEventListener(entry.type, entry.fn);
      } catch {}
      try {
        entry.el.__tnProgramWatched = false;
      } catch {}
    }
    trackedElementListeners = [];
  }

  function hasPageGesture() {
    try {
      const activation = globalThis.navigator && globalThis.navigator.userActivation;
      if (!activation) return true;
      if (activation.isActive || activation.hasBeenActive) return true;
    } catch {
      return true;
    }
    return userGestureSeen;
  }
  function disarmGestureListeners() {
    if (!gestureListenersArmed) return;
    gestureListenersArmed = false;
    for (const type of ['pointerdown', 'click', 'touchstart', 'keydown']) {
      untrackListener(document, type, onPageGesture, undefined);
    }
  }
  function onPageGesture() {
    userGestureSeen = true;
    disarmGestureListeners();
    const waiters = gestureWaiters;
    gestureWaiters = [];
    for (const resolve of waiters) resolve();
  }
  function armGestureListeners() {
    if (gestureListenersArmed || userGestureSeen || hasPageGesture()) return;
    gestureListenersArmed = true;
    for (const type of ['pointerdown', 'click', 'touchstart', 'keydown']) {
      trackListener(document, type, onPageGesture, undefined, false);
    }
  }
  function waitForPageGesture() {
    if (hasPageGesture()) return Promise.resolve();
    const startedAt = Date.now();
    armGestureListeners();
    return new Promise((/** @type {(value?: any) => void} */ resolve) => {
      gestureWaiters.push(() => {
        emitDebug({ type: 'gesture.wait', ms: Date.now() - startedAt });
        resolve();
      });
    });
  }
  function releaseGestureWaiters() {
    const waiters = gestureWaiters;
    gestureWaiters = [];
    for (const resolve of waiters) resolve();
  }
  function clearGestureResumeListeners() {
    for (const entry of gestureResumeListeners) {
      try { document.removeEventListener(entry.type, entry.fn); } catch {}
    }
    gestureResumeListeners = [];
  }
  function resumeContextOnGesture(context) {
    if (!context || context.state === 'closed' || !hasPageGesture()) return;
    void resumeWithTimeout(context, RESUME_TIMEOUT_MS);
  }
  function canWireSession(session) {
    return !!session && !!session.context && session.context.state !== 'closed';
  }
  /**
   * @param {any} context
   * @param {number} [ms]
   * @returns {Promise<void>}
   */
  function resumeWithTimeout(context, ms = RESUME_TIMEOUT_MS) {
    if (!context || context.state === 'closed' || !hasPageGesture()
      || typeof context.resume !== 'function') return Promise.resolve();
    const timeoutMs = Number.isFinite(ms) ? ms : RESUME_TIMEOUT_MS;
    return Promise.race([
      Promise.resolve()
        .then(() => context.resume())
        .then(
          () => {},
          () => {},
        ),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]).then(() => {});
  }
  let attachedResumeArmed = false;
  function resumeAttachedSessions() {
    for (const session of sessions) {
      try {
        if (session.mediaElements.size === 0) continue;
        if (session.context.state === 'suspended'
          && hasPageGesture()
          && typeof session.context.resume === 'function') {
          void resumeWithTimeout(session.context, RESUME_TIMEOUT_MS);
        }
      } catch {}
    }
    maybeDisarmAttachedResume();
  }
  function ensureAttachedResumeListeners() {
    if (attachedResumeArmed) return;
    attachedResumeArmed = true;
    trackListener(document, 'play', resumeAttachedSessions, true);
    trackListener(document, 'playing', resumeAttachedSessions, true);
  }
  function maybeDisarmAttachedResume() {
    if (!attachedResumeArmed) return;
    let held = false;
    try {
      for (const session of sessions) {
        if (session.mediaElements.size !== 0) { held = true; break; }
      }
    } catch {}
    if (held) return;
    attachedResumeArmed = false;
    untrackListener(document, 'play', resumeAttachedSessions, true);
    untrackListener(document, 'playing', resumeAttachedSessions, true);
  }
  /** @type {string} */
  let pinnedWorkletOrigin = '';
  /**
   * Strict shape check: chrome-extension scheme and the exact worklet path.
   * Returns the origin, or '' when the candidate is not a worklet URL at all.
   * @param {unknown} value
   */
  function workletUrlOrigin(value) {
    if (typeof value !== 'string') return '';
    /** @type {URL | null} */
    let parsed = null;
    try {
      parsed = new URL(value);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'chrome-extension:') return '';
    if (parsed.pathname !== WORKLET_SUFFIX) return '';
    return parsed.origin;
  }

  /** @param {unknown} value */
  function isValidWorkletUrl(value) {
    const origin = workletUrlOrigin(value);
    if (!origin) return false;
    if (!pinnedWorkletOrigin) return true;
    return origin === pinnedWorkletOrigin;
  }
  function readWorkletUrlAttribute() {
    /** @type {string | null} */
    let value = null;
    try {
      value = document.documentElement?.getAttribute(WORKLET_ATTR);
    } catch { value = null; }
    try {
      document.documentElement?.removeAttribute(WORKLET_ATTR);
    } catch {}
    const ok = typeof value === 'string'
      && value.startsWith('chrome-extension://')
      && value.endsWith(WORKLET_SUFFIX);
    return ok ? value : null;
  }
  const pendingWorkletUrlFallback = readWorkletUrlAttribute();
  try {
    if (pendingWorkletUrlFallback) {
      pinnedWorkletOrigin = new URL(pendingWorkletUrlFallback).origin;
    }
  } catch {
    pinnedWorkletOrigin = '';
  }
  /** @type {string|null} */
  let WORKLET_URL = null;
  /**
   * Resolve the worklet URL: START payload first, stored value next, the
   * pending-start DOM attribute re-read from disk last. Any candidate that
   * passes the strict shape check pins the document's extension origin, so a
   * hook that loaded before the content script wrote the attribute (or after an
   * earlier instance consumed it) recovers instead of failing closed forever.
   * @param {unknown} candidate
   */
  function ensureWorkletUrl(candidate) {
    /** @param {unknown} value @returns {string | null} */
    const accept = (value) => {
      if (!isValidWorkletUrl(value)) return null;
      WORKLET_URL = /** @type {string} */ (value);
      if (!pinnedWorkletOrigin) {
        pinnedWorkletOrigin = workletUrlOrigin(value);
        emitDebug({ type: 'worklet.pin', pinned: Boolean(pinnedWorkletOrigin) });
      }
      return WORKLET_URL;
    };
    if (!pinnedWorkletOrigin && !accept(readWorkletUrlAttribute())) return null;
    const fromCandidate = accept(candidate);
    if (fromCandidate) return fromCandidate;
    return accept(WORKLET_URL);
  }
  const MIN_GAIN_DB = -12;
  const MAX_GAIN_DB = 12;
  const MIN_TARGET_LUFS = -23;
  const MAX_TARGET_LUFS = -11;
  const MIN_CEILING_DB = -6;
  const MAX_CEILING_DB = -0.5;

  console.log('[hook] loaded, worklet:', WORKLET_URL);

  const originalConnect = AudioNode.prototype.connect;
  const originalPlay = HTMLMediaElement.prototype.play;
  const originalCreateMediaElementSource = AudioContext.prototype.createMediaElementSource;
  const historyApi = (typeof history !== 'undefined' && history)
    || (typeof window !== 'undefined' && window && window.history)
    || null;
  const originalHistoryPushState = historyApi ? historyApi.pushState : null;
  const originalHistoryReplaceState = historyApi ? historyApi.replaceState : null;
  /** @type {{ AudioContext?: any, OfflineAudioContext?: any, webkitAudioContext?: any }} */
  const patchedConstructorOriginals = {};

  const sessions = new Set();
  const contextSessions = new WeakMap();
  const mediaSessions = new WeakMap();
  /** @type {ReturnType<typeof createMediaSession> | null} */
  let mediaSessionPromise = null;
  const guardedMediaElements = new Set();
  const unmanagedMediaElements = new Set();
  /** @type {ReturnType<typeof trackTimeout> | null} */
  let recoveryBurstTimer = null;
  let recoveryBurstRemaining = 0;
  let recoveryBurstRunning = false;
  let userGestureSeen = false;
  let gestureListenersArmed = false;
  /** @type {Array<() => void>} */
  let gestureWaiters = [];
  /** @type {Array<{ type: string, fn: any }>} */
  let gestureResumeListeners = [];
  let workletModuleUnavailable = false;
  let workletFailureReported = false;

  const elementProgramGenerations = new WeakMap();
  const elementSources = (() => {
    const existingScopes = /** @type {any} */ (globalThis);
    if (existingScopes.__tnElementSources instanceof WeakMap) return existingScopes.__tnElementSources;
    const created = new WeakMap();
    try { existingScopes.__tnElementSources = created; } catch {}
    return created;
  })();
  /** @type {Map<any, string>} */
  const unprocessedReasons = new Map();
  /** @type {Set<any>} */
  const suspendedElements = new Set();
  /** @type {Set<any>} */
  const blockedCaptureElements = new Set();
  /** @type {IntersectionObserver | null} */
  let visibilityObserver = null;
  let noPinFailures = 0;
  let currentProgramGeneration = 0;
  let activeProgramElement = null;
  const activeProgramElements = new Set();
  let pendingProgramSwitch = false;
  /** @type {ReturnType<typeof trackTimeout> | null} */
  let programSwitchTimer = null;

  /** @param {any} mediaElement */
  function isAudibleProgramElement(mediaElement) {
    if (!mediaElement) return false;
    try {
      if (mediaElement.__tnInPiP !== true && mediaElement.__tnIntersecting === false) return false;
      const guardMutedOurs = mediaElement.__tnGuardMuted === true
        && mediaElement.__tnGuardPrevMuted === false;
      if (mediaElement.muted && !guardMutedOurs) return false;
      if (typeof mediaElement.volume === 'number' && mediaElement.volume === 0) return false;
    } catch {
      return true;
    }
    return true;
  }

  /** @param {any} mediaElement */
  function audibleGateTarget(mediaElement) {
    try {
      const entry = elementSources.get(mediaElement);
      const source = (entry && entry.source) || (entry && typeof entry.connect === 'function' ? entry : null)
        || mediaElement.__tnSource;
      if (!source) return null;
      if (entry && entry.session && entry.session.inputNode) {
        return { source, inputNode: entry.session.inputNode };
      }
      for (const session of sessions) {
        if (session && session.inputNode && session.mediaElements
          && session.mediaElements.has(mediaElement)) {
          return { source, inputNode: session.inputNode };
        }
      }
    } catch {}
    return null;
  }

  /** @param {any} mediaElement */
  function updateAudibleGate(mediaElement) {
    if (!mediaElement) return;
    const link = audibleGateTarget(mediaElement);
    if (!link || !link.source || typeof link.source.connect !== 'function') return;
    const audible = isAudibleProgramElement(mediaElement);
    const connected = mediaElement.__tnGateConnected === true;
    try {
      if (audible && !connected) {
        link.source.connect(link.inputNode);
        mediaElement.__tnGateConnected = true;
      } else if (!audible && connected) {
        try { link.source.disconnect(link.inputNode); } catch { link.source.disconnect(); }
        mediaElement.__tnGateConnected = false;
      }
    } catch {}
  }

  /** @type {{ active: boolean, observer: (MutationObserver|null), recovering: boolean, internalWiring: boolean, creatingContext: boolean, gainDb: number, targetLufs: number, ceilingDb: number, lastError: string, stopped: boolean, debugMode: boolean }} */
  const state = {
    active: false,
    observer: null,
    recovering: false,
    internalWiring: false,
    creatingContext: false,
    gainDb: 0,
    targetLufs: -16,
    ceilingDb: -1,
    lastError: '',
    stopped: false,
    debugMode: false,
  };

  /** @type {null | { integratedLufs: number|null, shortTermLufs: number|null, momentaryLufs: number|null, truePeakDb: number|null, appliedGainDb: number|null, normGainDb: number|null, userTrimDb: number|null, targetLufs: number|null, ceilingDb: number|null, mode: string, warm: boolean, at: number }} */
  let latestMeter = null;
  let meteringOn = false;

  if (globalThis.__tabNormalizerFrameGate?.excluded === true) {
    return;
  }

  try {
    if (typeof globalThis.__tnDisposeV6 === 'function') {
      globalThis.__tnDisposeV6();
    }
  } catch {}

  function emitDebug(event) {
    if (!state.debugMode) return;
    try {
      window.postMessage({ channel: NAV_CHANNEL, type: DEBUG_SIGNAL, event }, '*');
    } catch {}
  }

  function debugErrorCode(message) {
    const text = String(message || '');
    if (/Invalid worklet URL/i.test(text)) return 'WORKLET_URL';
    if (/Worklet unavailable/i.test(text)) return 'WORKLET_OFFLINE';
    if (/processor error/i.test(text)) return 'PROCESSOR';
    if (/AudioWorkletNode creation failed/i.test(text)) return 'WORKLET_NODE';
    if (/closed/i.test(text)) return 'CONTEXT_CLOSED';
    if (/interrupted/i.test(text)) return 'CONTEXT_INTERRUPTED';
    if (/suspended/i.test(text)) return 'CONTEXT_SUSPENDED';
    if (/Attach media failed/i.test(text)) return 'ATTACH';
    if (/Bootstrap failed/i.test(text)) return 'BOOTSTRAP';
    return 'ERROR';
  }

  function pushControlSignal(type, result) {
    try {
      window.postMessage({ channel: NAV_CHANNEL, type, result }, '*');
    } catch {}
  }

  function tnDispatchCore(action, payload) {
    if (action === 'start') {
      start(payload || null);
      return status();
    }
    if (action === 'setGain') {
      setGain(payload && payload.gainDb);
      return status();
    }
    if (action === 'setTargetLufs') {
      setTargetLufs(payload && payload.targetLufs);
      return status();
    }
    if (action === 'setCeilingDb') {
      setCeilingDb(payload && payload.ceilingDb);
      return status();
    }
    if (action === 'setDebug') {
      state.debugMode = Boolean(payload && payload.debug);
      return status();
    }
    if (action === 'status') return status();
    if (action === 'stop') {
      stop();
      return status();
    }
    if (action === 'destroy') {
      dispose();
      return { ok: true, alive: false, active: false, error: '' };
    }
    return status();
  }

  function tnDispatch(action, payload) {
    return tnDispatchCore(action, payload);
  }

  function dispose() {
    try {
      stop();
    } catch {}
    try {
      parkSessionsForPassthrough();
    } catch {}
    try {
      untrackListeners();
    } catch {}
    try {
      restorePatchedPrototypes();
    } catch {}
    removeControlSurface();
  }

  function parkSessionsForPassthrough() {
    for (const session of Array.from(sessions)) {
      try {
        for (const mediaElement of Array.from(session.mediaElements || [])) {
          try {
            mediaElement.__tnAttached = false;
            mediaElement.__tnProgramWatched = false;
          } catch {}
          try { session.mediaElements.delete(mediaElement); } catch {}
        }
        try { session.sources.clear(); } catch {}
      } catch {}
      try { sessions.delete(session); } catch {}
      try {
        if (contextSessions.get(session.context) === session) contextSessions.delete(session.context);
      } catch {}
      try {
        if (mediaSessions.get(document) === session) mediaSessions.delete(document);
      } catch {}
    }
    try { deferredCaptureElements.clear(); } catch {}
    try { suspendedElements.clear(); } catch {}
    try { blockedCaptureElements.clear(); } catch {}
    try {
      if (visibilityObserver) {
        visibilityObserver.disconnect();
        visibilityObserver = null;
      }
    } catch {}
  }

  function releaseSessions() {
    for (const session of Array.from(sessions)) {
      try {
        for (const mediaElement of Array.from(session.mediaElements || [])) {
          try {
            detachMediaElement(mediaElement);
          } catch {}
        }
        if (session.workletNode) {
          try { session.inputNode.disconnect(session.workletNode); } catch {}
          try { session.workletNode.disconnect(session.outputNode); } catch {}
        }
        try { session.inputNode.disconnect(session.outputNode); } catch {}
        for (const source of Array.from(session.sources || [])) {
          try { source.disconnect(); } catch {}
        }
        try { session.sources.clear(); } catch {}
        try { session.mediaElements.clear(); } catch {}
        if (session.context && session.context.state !== 'closed'
          && typeof session.context.close === 'function') {
          void session.context.close().catch(() => {});
        }
      } catch {}
      try {
        sessions.delete(session);
      } catch {}
      try {
        if (mediaSessions.get(document) === session) mediaSessions.delete(document);
      } catch {}
    }
    try {
      deferredCaptureElements.clear();
    } catch {}
    try {
      guardedMediaElements.clear();
    } catch {}
    try {
      unmanagedMediaElements.clear();
    } catch {}
  }

  function unprocessedBreakdown() {
    /** @type {{ pageOwned: number, corsPreflight: number, drm: number, unsupported: number, suspended: number, noPin: number }} */
    const out = { pageOwned: 0, corsPreflight: 0, drm: 0, unsupported: 0, suspended: suspendedElements.size, noPin: noPinFailures };
    for (const reason of unprocessedReasons.values()) {
      if (reason === 'page-owned') out.pageOwned += 1;
      else if (reason === 'cors-preflight') out.corsPreflight += 1;
      else if (reason === 'drm') out.drm += 1;
      else if (reason === 'unsupported') out.unsupported += 1;
    }
    return out;
  }

  function currentContextState() {
    for (const session of sessions) {
      if (session.kind !== 'media') continue;
      try { return String(session.context.state); } catch { return 'unknown'; }
    }
    return 'none';
  }

  function status() {
    return {
      ok: true,
      alive: true,
      active: isHookActive(),
      processing: isHookProcessing(),
      gainDb: state.gainDb,
      targetLufs: state.targetLufs,
      ceilingDb: state.ceilingDb,
      error: state.lastError,
      unprocessed: unmanagedMediaElements.size,
      reasons: unprocessedBreakdown(),
      contextState: currentContextState(),
      workletPinned: Boolean(pinnedWorkletOrigin),
      meter: state.active ? latestMeter : null,
    };
  }

  function removeControlSurface() {
    try {
      delete globalThis.__tnHookV6;
    } catch {
      globalThis.__tnHookV6 = undefined;
    }
  }

  globalThis.__tnHookV6 = tnDispatch;
  globalThis.__tnDisposeV6 = dispose;

  installLoadTimePatches();

  function installLoadTimePatches() {
    try { patchCreateMediaElementSource(); } catch {}
    try { patchAttachShadow(); } catch {}
    try { patchPlay(); } catch {}
  }

  /**
   * Nothing is muted and nothing is retried: the element keeps playing at
   * its native level.
   * @param {any} mediaElement
   * @param {string} reason
   */
  function markUnprocessed(mediaElement, reason) {
    if (!mediaElement) return;
    unprocessedReasons.set(mediaElement, reason);
    unmanagedMediaElements.add(mediaElement);
    try { mediaElement.__tnUnprocessedReason = reason; } catch {}
    emitDebug({ type: 'capture.skip', reason });
  }

  function bindLifecycleListeners() {
    trackListener(document, 'visibilitychange', handleLifecycleEvent);
    trackListener(window, 'focus', handleLifecycleEvent);
    trackListener(window, 'pageshow', handleLifecycleEvent);
  }

  function unbindLifecycleListeners() {
    untrackListener(document, 'visibilitychange', handleLifecycleEvent);
    untrackListener(window, 'focus', handleLifecycleEvent);
    untrackListener(window, 'pageshow', handleLifecycleEvent);
  }

  /** @type {ReturnType<typeof trackTimeout> | null} */
  let lifecycleTimer = null;

  function handleLifecycleEvent() {
    if (!state.active) return;
    if (lifecycleTimer) return;
    lifecycleTimer = trackTimeout(() => {
      lifecycleTimer = null;
      scheduleRecoveryBurst();
    }, 200);
  }

  /**
   * @param {{ gainDb?: number, targetLufs?: number, ceilingDb?: number, workletUrl?: unknown, debug?: unknown }|null} [nextState]
   */
  function start(nextState = null) {
    const wasActive = state.active;
    state.stopped = false;
    if (nextState && typeof nextState === 'object') {
      state.gainDb = normalizeGainDb(nextState.gainDb);
      if (Object.prototype.hasOwnProperty.call(nextState, 'targetLufs')) state.targetLufs = normalizeTargetLufs(nextState.targetLufs);
      if (Object.prototype.hasOwnProperty.call(nextState, 'ceilingDb')) state.ceilingDb = normalizeCeilingDb(nextState.ceilingDb);
      state.debugMode = Boolean(nextState.debug);
    }
    const resolvedUrl = ensureWorkletUrl(
      nextState && typeof nextState === 'object' ? nextState.workletUrl : null,
    );
    if (!resolvedUrl) {
      noPinFailures += 1;
      setError('Invalid worklet URL: expected a chrome-extension:// URL ending in /audio/normalizer-worklet.js.');
      return;
    }
    noPinFailures = 0;
    state.active = true;
    meteringOn = true;
    state.gainDb = normalizeGainDb(state.gainDb);
    state.lastError = '';
    armGestureListeners();
    bindLifecycleListeners();

    if (!mediaSessions.has(document) && !mediaSessionPromise) {
      void ensureMediaSession().catch(() => {});
    }

    if (wasActive) {
      routeSessions();
      updateSessionGains();
      updateSessionMetering();
      reportStatus('HOOK_STATUS');
      return;
    }

    clearRecoveryBurst();
    console.log('[hook] starting');
    try {
      bootstrap();
    } catch (e) {
      console.error('[hook] bootstrap failed:', e);
      setError(`Bootstrap failed: ${e.message || e}`);
    }
    attachExistingMediaElements(true);
    rewatchAttachedMediaElements();
    routeSessions();
    updateSessionGains();
    notifySessionStarts();
    if (currentProgramGeneration > 0 || activeProgramElement) {
      currentProgramGeneration += 1;
      broadcastProgramReset(currentProgramGeneration);
    }
    void recoverAudio();
    scheduleRecoveryBurst();
    reportStatus('HOOK_STARTED');
  }

  function setGain(gainDb) {
    state.gainDb = normalizeGainDb(gainDb);
    updateSessionGains();
    reportStatus('HOOK_STATUS');
  }

  function setTargetLufs(targetLufs) {
    state.targetLufs = normalizeTargetLufs(targetLufs);
    updateSessionKnobs();
    reportStatus('HOOK_STATUS');
  }

  function setCeilingDb(ceilingDb) {
    state.ceilingDb = normalizeCeilingDb(ceilingDb);
    updateSessionKnobs();
    reportStatus('HOOK_STATUS');
  }

  function stop() {
    if (!state.active) return;
    state.active = false;
    meteringOn = false;
    latestMeter = null;
    updateSessionMetering();
    state.stopped = true;
    disarmGestureListeners();
    releaseGestureWaiters();
    clearGestureResumeListeners();
    activeProgramElements.clear();
    pendingProgramSwitch = false;
    if (programSwitchTimer) {
      untrackTimeout(programSwitchTimer);
      programSwitchTimer = null;
    }
    clearRecoveryBurst();
    console.log('[hook] stopping');
    restoreAllHookGuards();

    for (const session of sessions) {
      bypassSession(session);
    }

    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (visibilityObserver) {
      try { visibilityObserver.disconnect(); } catch {}
      visibilityObserver = null;
    }

    for (const session of Array.from(sessions)) {
      maybeCloseIdleMediaSession(session);
    }
    try {
      deferredCaptureElements.clear();
    } catch {}
    maybeDisarmAttachedResume();

    unbindLifecycleListeners();
    untrackTimeout(lifecycleTimer);
    lifecycleTimer = null;
    teardownElementListeners();
    untrackListeners((entry) => entry.keepOnStop === true);
    if (attachedResumeArmed) {
      attachedResumeArmed = false;
      untrackListener(document, 'play', resumeAttachedSessions, true);
      untrackListener(document, 'playing', resumeAttachedSessions, true);
    }
    untrackAllTimers();

    reportStatus('HOOK_STOPPED');
  }

  function maybeCloseIdleMediaSession(session) {
    if (!session || session.kind !== 'media') return;
    if (session.captured) {
      if (session.mediaElements.size !== 0) return;
      if (state.active) return;
      try {
        if (typeof session.context.suspend === 'function'
          && session.context.state === 'running') {
          void session.context.suspend().catch(() => {});
        }
      } catch {}
      return;
    }
    if (session.mediaElements.size !== 0) return;
    if (session.sources.size !== 0) return;
    if (state.active) return;
    try {
      if (typeof session.context.close === 'function'
        && session.context.state !== 'closed') {
        void session.context.close().catch(() => {});
      }
    } catch {}
    teardownSession(session);
  }

  function patchHistory() {
    if (!historyApi || typeof originalHistoryPushState !== 'function') return;
    if (historyApi.pushState !== originalHistoryPushState) return;
    const wrap = (original) => /** @this {any} */ function (...args) {
      const result = original.apply(this, args);
      try {
        window.postMessage({
          channel: NAV_CHANNEL,
          type: NAV_SIGNAL,
          href: String(location.href || ''),
        }, '*');
      } catch {}
      return result;
    };
    try {
      historyApi.pushState = wrap(originalHistoryPushState);
      if (typeof originalHistoryReplaceState === 'function') {
        historyApi.replaceState = wrap(originalHistoryReplaceState);
      }
    } catch {
      try { historyApi.pushState = originalHistoryPushState; } catch {}
      if (originalHistoryReplaceState) {
        try { historyApi.replaceState = originalHistoryReplaceState; } catch {}
      }
    }
  }

  function unpatchHistory() {
    if (!historyApi) return;
    try {
      if (originalHistoryPushState && historyApi.pushState !== originalHistoryPushState) {
        historyApi.pushState = originalHistoryPushState;
      }
      if (originalHistoryReplaceState && historyApi.replaceState !== originalHistoryReplaceState) {
        historyApi.replaceState = originalHistoryReplaceState;
      }
    } catch {}
  }

  function bootstrap() {
    patchConnect();
    patchPlay();
    patchHistory();
    patchCreateMediaElementSource();
    observeDom();

    try {
      const OrigAC = /** @type {typeof AudioContext & {__tnPatched?: boolean}} */ (window.AudioContext);
      if (OrigAC && !OrigAC.__tnPatched) {
        class PatchedAudioContext extends OrigAC {
          constructor(...args) {
            super(...args);
            if (state.creatingContext || this.state === 'closed') return;
            try { ensureContextSession(this); } catch {}
          }
        }
        PatchedAudioContext.__tnPatched = true;
        patchedConstructorOriginals.AudioContext = OrigAC;
        window.AudioContext = /** @type {typeof AudioContext & {__tnPatched?: boolean}} */ (PatchedAudioContext);
      }

      const OrigOAC = /** @type {typeof OfflineAudioContext & {__tnPatched?: boolean}} */ (window.OfflineAudioContext);
      if (OrigOAC && !OrigOAC.__tnPatched) {
        const Parent = /** @type {{ new (...a: any[]): OfflineAudioContext & {__tnPatched?: boolean} }} */ (OrigOAC);
        class PatchedOfflineAudioContext extends Parent {
          constructor(...args) {
            super(...args);
            if (state.creatingContext) return;
            try { ensureContextSession(this); } catch {}
          }
        }
        PatchedOfflineAudioContext.__tnPatched = true;
        patchedConstructorOriginals.OfflineAudioContext = OrigOAC;
        window.OfflineAudioContext = /** @type {typeof OfflineAudioContext & {__tnPatched?: boolean}} */ (PatchedOfflineAudioContext);
      }

      if (window.webkitAudioContext) {
        const Orig = /** @type {typeof AudioContext & {__tnPatched?: boolean}} */ (window.webkitAudioContext);
        if (!Orig.__tnPatched) {
          class PatchedWebkitAudioContext extends Orig {
            constructor(...args) {
              super(...args);
              if (state.creatingContext || this.state === 'closed') return;
              try { ensureContextSession(this); } catch {}
            }
          }
          PatchedWebkitAudioContext.__tnPatched = true;
          patchedConstructorOriginals.webkitAudioContext = Orig;
          window.webkitAudioContext = /** @type {typeof AudioContext & {__tnPatched?: boolean}} */ (PatchedWebkitAudioContext);
        }
      }
    } catch {}

    try { scanExistingContexts(); } catch {}
  }

  function scanExistingContexts() {
    const candidates = new Set();

    const knownKeys = ['audioCtx', 'audioContext', 'ctx', 'context', 'actx', 'ac'];
    for (const key of knownKeys) {
      try {
        const val = window[key];
        if (val && typeof val === 'object') candidates.add(val);
      } catch {}
    }

    if (candidates.size === 0) {
      let scanned = 0;
      try {
        for (const key of Object.keys(window)) {
          if (scanned++ > 200) break;
          if (!/audio|ctx|context/i.test(key)) continue;
          try {
            const val = window[key];
            if (val && typeof val === 'object') candidates.add(val);
          } catch {}
        }
      } catch {}
    }

    for (const c of candidates) {
      try {
        if (c && typeof c === 'object' &&
            c.state !== 'closed' &&
            Number.isFinite(c.sampleRate) &&
            c.destination && typeof c.createGain === 'function') {
          ensureContextSession(c);
        }
      } catch {}
    }
  }

  function patchConnect() {
    if (AudioNode.prototype.__tnConnect) return;
    AudioNode.prototype.__tnConnect = true;

    AudioNode.prototype.connect = function (dest, out = undefined, inp = undefined) {
      if (this.context && this.context.state === 'closed') return dest;
      if (!state.internalWiring && state.active && this.context && dest === this.context.destination) {
        const s = ensureContextSession(this.context);
        if (s) return originalConnect.call(this, s.inputNode, out, inp);
      }
      return originalConnect.call(this, dest, out, inp);
    };
  }

  /** @type {WeakMap<object, Set<object>>} */
  const pendingPlayAttempts = new WeakMap();

  /** @param {any} mediaElement */
  function beginPlayAttempt(mediaElement) {
    let attempts = pendingPlayAttempts.get(mediaElement);
    if (!attempts) {
      attempts = new Set();
      pendingPlayAttempts.set(mediaElement, attempts);
    }
    const token = {};
    attempts.add(token);
    return token;
  }

  /**
   * @param {any} mediaElement
   * @param {object} token
   * @param {boolean} confirmed
   */
  function finishPlayAttempt(mediaElement, token, confirmed) {
    const attempts = pendingPlayAttempts.get(mediaElement);
    if (attempts) {
      attempts.delete(token);
      if (attempts.size === 0) pendingPlayAttempts.delete(mediaElement);
    }
    if (confirmed) handleElementPlaybackStart(mediaElement);
  }

  /** @param {any} mediaElement */
  function hasPendingPlayAttempt(mediaElement) {
    const attempts = pendingPlayAttempts.get(mediaElement);
    return !!attempts && attempts.size > 0;
  }

  function patchPlay() {
    if (HTMLMediaElement.prototype.__tnPlay) return;
    HTMLMediaElement.prototype.__tnPlay = true;

    HTMLMediaElement.prototype.play = function (...args) {
      const managed = state.active && (!this.__tnWebAudio || this.__tnAttached);
      /** @type {ReturnType<typeof beginPlayAttempt> | null} */
      let attempt = null;
      if (managed) {
        watchProgramBoundaries(this);
        attempt = beginPlayAttempt(this);
        void attachMediaElement(this);
      }
      let started;
      try {
        started = originalPlay.apply(this, args);
      } catch (err) {
        if (attempt) finishPlayAttempt(this, attempt, false);
        throw err;
      }
      if (attempt && started && typeof started.then === 'function') {
        started.then(
          () => { finishPlayAttempt(this, attempt, true); },
          () => { finishPlayAttempt(this, attempt, false); },
        );
      } else if (attempt) {
        finishPlayAttempt(this, attempt, false);
      }
      return started;
    };
  }

  function patchCreateMediaElementSource() {
    if (AudioContext.prototype.__tnMediaSource) return;
    AudioContext.prototype.__tnMediaSource = true;

    AudioContext.prototype.createMediaElementSource = function (el) {
      const pageOwned = Boolean(el) && !state.internalWiring;
      if (pageOwned) {
        el.__tnWebAudio = true;
        markUnprocessed(el, 'page-owned');
      }
      return originalCreateMediaElementSource.call(this, el);
    };
  }

  function observeDom() {
    patchAttachShadow();
    if (state.observer) {
      scanShadowRoots();
      return;
    }

    /** @type {ReturnType<typeof trackTimeout> | null} */
    let observerTimer = null;
    let pendingBatches = [];
    const MAX_MUTATIONS_PER_FLUSH = 200;

    function flushMutations() {
      observerTimer = null;
      const batch = pendingBatches.slice(0, MAX_MUTATIONS_PER_FLUSH);
      pendingBatches = pendingBatches.slice(batch.length);
      const seenAttach = new Set();
      const queueAttach = (el) => {
        if (!el || seenAttach.has(el)) return;
        seenAttach.add(el);
        void attachMediaElement(el);
      };
      const scannedClassRoots = new Set();
      const seenDetach = new Set();
      const scannedRemovedRoots = new Set();
      for (const m of batch) {
        if (m && m.type === 'attributes') {
          const target = m.target;
          if (!(target instanceof Element)) continue;
          if (isMediaElement(target)) {
            if (state.active) queueAttach(target);
            if (m.attributeName === 'src') noteItemBoundary(target, 'attribute');
            continue;
          }
          if (m.attributeName !== 'class') continue;
          if (scannedClassRoots.has(target)) continue;
          scannedClassRoots.add(target);
          for (const media of target.querySelectorAll?.('audio, video') ?? []) {
            if (state.active) queueAttach(media);
          }
          continue;
        }
        for (const node of m.removedNodes ?? []) {
          try {
            if (!(node instanceof Element)) continue;
            if (!scannedRemovedRoots.has(node)) {
              scannedRemovedRoots.add(node);
              if (isMediaElement(node) && !seenDetach.has(node)) {
                seenDetach.add(node);
                detachMediaElement(node);
              }
              for (const media of node.querySelectorAll?.('audio, video') ?? []) {
                if (seenDetach.has(media)) continue;
                seenDetach.add(media);
                detachMediaElement(media);
              }
              if (node.shadowRoot) detachShadowMedia(node.shadowRoot, new Set());
            }
          } catch {}
        }
        for (const node of m.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (isMediaElement(node)) {
            queueAttach(node);
          }
          for (const media of node.querySelectorAll?.('audio, video') ?? []) {
            queueAttach(media);
          }
          try {
            if (node.shadowRoot) observeShadowRoot(node.shadowRoot);
          } catch {}
        }
      }
      if (pendingBatches.length > 0) {
        observerTimer = trackTimeout(flushMutations, 0);
      }
    }

    state.observer = new MutationObserver((mutations) => {
      if (!state.active) return;
      for (const m of mutations ?? []) pendingBatches.push(m);
      if (observerTimer) return;

      observerTimer = trackTimeout(flushMutations, 100);
    });

    state.observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'poster', 'class'],
    });
    scanShadowRoots();
  }

  /** @param {any} root */
  function observeShadowRoot(root) {
    if (!root) return;
    if (state.observer && /** @type {any} */ (root).__tnObserver === state.observer) return;
    if (state.observer && /** @type {any} */ (root).__tnObserver !== state.observer) {
      try {
        state.observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src', 'poster', 'class'],
        });
        /** @type {any} */ (root).__tnObserved = true;
        /** @type {any} */ (root).__tnObserver = state.observer;
      } catch {}
    }
    try {
      for (const media of root.querySelectorAll?.('audio, video') ?? []) {
        void attachMediaElement(media);
      }
      for (const el of root.querySelectorAll?.('*') ?? []) {
        if (el.shadowRoot) observeShadowRoot(el.shadowRoot);
      }
    } catch {}
  }

  /** @type {any} */
  let shadowScanObserver = null;
  function scanShadowRoots() {
    if (state.observer && shadowScanObserver === state.observer) return;
    shadowScanObserver = state.observer;
    try {
      const hosts = document.querySelectorAll?.('*') ?? [];
      for (const el of hosts) {
        if (el.shadowRoot) observeShadowRoot(el.shadowRoot);
      }
    } catch {}
  }

  /** @param {any} root @param {Set<any>} seen */
  function detachShadowMedia(root, seen) {
    if (!root || seen.has(root)) return;
    seen.add(root);
    try {
      for (const media of root.querySelectorAll?.('audio, video') ?? []) {
        detachMediaElement(media);
      }
      for (const el of root.querySelectorAll?.('*') ?? []) {
        if (el && el.shadowRoot) detachShadowMedia(el.shadowRoot, seen);
      }
    } catch {}
  }

  function patchAttachShadow() {
    try {
      const proto = Element.prototype;
      if (!proto) return;
      if (/** @type {any} */ (proto).__tnAttachShadow) return;
      /** @type {any} */ (proto).__tnAttachShadow = true;
      const originalAttachShadow = proto.attachShadow;
      if (typeof originalAttachShadow !== 'function') return;
      /** @param {any[]} args */
      /** @type {any} */ (proto).attachShadow = function (...args) {
        const root = originalAttachShadow.apply(this, args);
        try {
          if (state.observer) observeShadowRoot(root);
        } catch {}
        return root;
      };
    } catch {}
  }

  function attachExistingMediaElements(quiet = false) {
    for (const media of document.querySelectorAll('audio, video')) {
      void attachMediaElement(media, quiet);
    }
    scanShadowRoots();
  }

  function ensureContextSession(context) {
    let session = contextSessions.get(context);
    if (session) return session;

    if (context.state === 'closed') {
      console.log('[hook] skipping closed context');
      return null;
    }

    session = createSession(context, 'context');
    contextSessions.set(context, session);
    sessions.add(session);

    if (state.active && session.readyResolved && !session.workletNode) {
      attachWorklet(session);
    }
    return session;
  }

  async function ensureMediaSession() {
    if (mediaSessions.has(document)) {
      return mediaSessions.get(document);
    }

    if (mediaSessionPromise) {
      return mediaSessionPromise;
    }

    mediaSessionPromise = createMediaSession();

    try {
      return await mediaSessionPromise;
    } finally {
      mediaSessionPromise = null;
    }
  }

  async function createMediaSession() {
    /** @type {AudioContext|undefined} */
    let context;
    if (!hasPageGesture()) {
      await waitForPageGesture();
      if (!state.active || state.stopped) return /** @type {*} */ (null);
    }
    state.creatingContext = true;
    try {
      context = new AudioContext({ latencyHint: 'interactive' });
    } catch (e) {
      console.warn('[hook] AudioContext creation failed:', e.message || e);
    } finally {
      state.creatingContext = false;
    }

    if (!context) return /** @type {*} */ (null);

    console.log('[hook] AudioContext created, state:', context.state, 'sampleRate:', context.sampleRate);
    clearGestureResumeListeners();
    const resumeOnGesture = () => {
      clearGestureResumeListeners();
      resumeContextOnGesture(context);
    };
    document.addEventListener('click', resumeOnGesture);
    document.addEventListener('touchstart', resumeOnGesture);
    document.addEventListener('keydown', resumeOnGesture);
    document.addEventListener('pointerdown', resumeOnGesture);
    gestureResumeListeners = [
      { type: 'click', fn: resumeOnGesture },
      { type: 'touchstart', fn: resumeOnGesture },
      { type: 'keydown', fn: resumeOnGesture },
      { type: 'pointerdown', fn: resumeOnGesture },
    ];
    ensureAttachedResumeListeners();
    if (hasPageGesture() && context.state !== 'closed') {
      await resumeWithTimeout(context, RESUME_TIMEOUT_MS);
    }
    if (context.state === 'running') {
      clearGestureResumeListeners();
    }
    const session = createSession(context, 'media');
    mediaSessions.set(document, session);
    sessions.add(session);

    if (state.active && session.readyResolved && !session.workletNode) {
      attachWorklet(session);
    }

    await session.ready;
    return session;
  }

  /**
   * Bind this instance's teardown-tracked `statechange` listener to a session's
   * context. Called for a session this instance creates AND for one it ADOPTS:
   * the previous instance's copy was released by its own sweep, so the new owner
   * must watch the context it now routes.
   * @param {any} session
   */
  function watchSessionContext(session) {
    const context = session && session.context;
    if (!context) return;
    trackListener(context, 'statechange', () => {
      if (!sessions.has(session) || session.context !== context) return;
      if (!state.active) return;
      emitDebug({ type: 'context.state', state: String(context.state) });
      if (context.state === 'closed') {
        setError('Audio context closed. Reconnecting…');
        teardownSession(session);
        void recoverAudio();
        return;
      }
      if (context.state === 'running') {
        session.suspensionRecoveryPending = false;
        if (state.lastError === 'Audio context remains suspended. Resume playback to restore audio.'
          || state.lastError === INTERRUPTED_ERROR) {
          state.lastError = '';
        }
      }
      if (context.state === 'interrupted' && session.mediaElements.size > 0) {
        if (!session.suspensionRecoveryPending) {
          session.suspensionRecoveryPending = true;
          scheduleRecoveryBurst();
        }
        setError(INTERRUPTED_ERROR);
      } else if (context.state === 'suspended' && session.mediaElements.size > 0
        && !session.suspensionRecoveryPending) {
        session.suspensionRecoveryPending = true;
        scheduleRecoveryBurst();
      }
      reportStatus('HOOK_STATUS');
    }, undefined, true);
  }

  function createSession(context, kind) {
    const inputNode = context.createGain();
    const outputNode = context.createGain();

    if (context.state !== 'closed') {
      state.internalWiring = true;
      try {
        originalConnect.call(inputNode, outputNode);
        originalConnect.call(outputNode, context.destination);
      } finally {
        state.internalWiring = false;
      }
    }

    const session = {
      context,
      inputNode,
      outputNode,
      workletNode: null,
      workletFailed: false,
      readyResolved: false,
      /** @type {Promise<void> | null} */
      ready: null,
      sources: new Set(),
      mediaElements: new Set(),
      kind,
      captured: false,
      processorFailures: 0,
      suspensionRecoveryPending: false,
      lastResetGeneration: null,
      pendingResetGeneration: null,
    };

    watchSessionContext(session);

    session.ready = Promise.resolve();
    if (workletModuleUnavailable) {
      session.workletFailed = true;
      session.readyResolved = true;
    } else {
      session.ready = Promise.resolve()
        .then(() => {
          if (context.state === 'closed') return null;
          return context.audioWorklet.addModule(WORKLET_URL || '');
        })
        .then(async (loaded) => {
          if (loaded === null) return;
          if (context.state === 'closed') {
            session.workletFailed = true;
            session.readyResolved = true;
            return;
          }
          emitDebug({ type: 'worklet.load' });
          if (hasPageGesture()) await resumeWithTimeout(context, RESUME_TIMEOUT_MS);
          session.readyResolved = true;
          if (!state.active || session.workletNode || session.workletFailed) return;
          attachWorklet(session);
        })
        .catch((e) => {
          recordWorkletFailure(session, e);
        });
    }

    return session;
  }

  function recordWorkletFailure(session, e) {
    emitDebug({ type: 'worklet.fail' });
    workletModuleUnavailable = true;
    if (session) {
      session.workletFailed = true;
      session.readyResolved = true;
    }
    if (!workletFailureReported) {
      workletFailureReported = true;
      console.warn('[hook] worklet module unavailable; using bypass mode:', e && (e.message || e));
      setError('Worklet unavailable. Audio passes through unprocessed.');
    }
    if (session && state.active && canWireSession(session)) bypassSession(session);
  }

  function routeSessions() {
    for (const session of sessions) {
      if (session.workletNode) {
        routeSession(session, session.workletNode);
      } else if (session.readyResolved && state.active) {
        attachWorklet(session);
      }
    }
  }

  function attachWorklet(session) {
    if (!session || session.workletNode || !session.readyResolved || !state.active
      || session.workletFailed || workletModuleUnavailable || !canWireSession(session)) return;

    try {
      const workletNode = new AudioWorkletNode(session.context, 'loudness-normalizer', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCountMode: 'max',
        channelInterpretation: 'speakers',
      });

      workletNode.port.onmessage = (event) => noteMeterMessage(event);

      workletNode.onprocessorerror = (e) => {
        console.error('[hook] worklet processor error:', e);
        emitDebug({ type: 'worklet.fail' });
        try { session.inputNode.disconnect(workletNode); } catch {}
        try { workletNode.disconnect(session.outputNode); } catch {}
        try { session.inputNode.disconnect(session.outputNode); } catch {}
        if (canWireSession(session)) {
          try { session.inputNode.connect(session.outputNode); } catch {}
        } else {
          teardownSession(session);
          return;
        }
        session.workletNode = null;
        session.processorFailures = (session.processorFailures || 0) + 1;
        setError('Audio processor error. Retrying…');
        if (!state.recovering) {
          state.recovering = true;
          const delay = session.processorFailures > 2 ? 2000 : 500;
          trackTimeout(() => {
            state.recovering = false;
            try {
              if (session.processorFailures > 4) return;
              void recoverAudio();
            } catch {}
          }, delay);
        }
      };

      console.log('[hook] worklet node created, routing audio through normalizer');
      state.lastError = '';
      routeSession(session, workletNode);
      updateSessionGain(session);
      notifySessionStart(session);
      flushPendingProgramReset(session);
      reportStatus('HOOK_STATUS');
    } catch (e) {
      console.error('[hook] AudioWorkletNode creation failed:', e.message || e);
      emitDebug({ type: 'worklet.fail' });
      console.log('[hook] audio will pass through unprocessed (bypass mode)');
      setError(`AudioWorkletNode creation failed: ${e.message || e}`);
    }
  }

  function routeSession(session, workletNode) {
    if (!session || !workletNode) return;
    if (!canWireSession(session)) {
      teardownSession(session);
      return;
    }

    try { session.inputNode.disconnect(session.outputNode); } catch {}
    try { session.inputNode.disconnect(workletNode); } catch {}
    try { workletNode.disconnect(session.outputNode); } catch {}

    try {
      session.inputNode.connect(workletNode);
      workletNode.connect(session.outputNode);
    } catch {
      bypassSession(session);
      return;
    }
    session.workletNode = workletNode;
    emitDebug({ type: 'route.select', route: 'worklet' });
    emitDebug({ type: 'bypass.off' });
  }

  function bypassSession(session) {
    if (!session || session.bypassRamping) return;

    const workletNode = session.workletNode;
    if (workletNode) {
      session.bypassRamping = true;
      try {
        workletNode.port.postMessage({ type: 'set-gain-db', gainDb: 0 });
      } catch {}
      setTimeout(() => {
        session.bypassRamping = false;
        cutBypassRoute(session, workletNode);
      }, BYPASS_RAMP_MS);
      return;
    }

    cutBypassRoute(session, null);
  }

  function cutBypassRoute(session, workletNode) {
    emitDebug({ type: 'route.select', route: 'bypass' });
    emitDebug({ type: 'bypass.on' });
    try {
      if (workletNode) {
        session.inputNode.disconnect(workletNode);
        workletNode.disconnect(session.outputNode);
      }
    } catch {}

    try { session.inputNode.disconnect(session.outputNode); } catch {}

    if (canWireSession(session)) {
      try {
        session.inputNode.connect(session.outputNode);
      } catch {}
      try {
        if (state.active && session.context.state === 'suspended'
          && typeof session.context.resume === 'function') {
          void resumeWithTimeout(session.context, RESUME_TIMEOUT_MS);
        }
      } catch {}
    } else {
      teardownSession(session);
    }
  }

  function updateSessionGains() {
    for (const session of sessions) {
      updateSessionGain(session);
    }
  }

  function notifySessionStarts() {
    for (const session of sessions) {
      notifySessionStart(session);
    }
  }

  function updateSessionGain(session) {
    if (!session?.workletNode) return;
    emitDebug({ type: 'trim.apply', db: state.gainDb });
    try {
      session.workletNode.port.postMessage({ type: 'set-gain-db', gainDb: state.gainDb });
    } catch {}
    postSessionKnobs(session);
  }

  function postSessionKnobs(session) {
    if (!session?.workletNode) return;
    try {
      session.workletNode.port.postMessage({ type: 'set-target-lufs', targetLufs: state.targetLufs });
    } catch {}
    try {
      session.workletNode.port.postMessage({ type: 'set-ceiling-db', ceilingDb: state.ceilingDb });
    } catch {}
  }

  function updateSessionKnobs() {
    for (const session of sessions) {
      postSessionKnobs(session);
    }
  }

  function notifySessionStart(session) {
    if (!session?.workletNode) return;
    try {
      session.workletNode.port.postMessage({ type: 'start-normalizing' });
    } catch {}
    setSessionMetering(session, meteringOn);
    flushPendingProgramReset(session);
  }

  /**
   * Metering is read-only: the port subscription never touches a sample.
   * @param {any} session
   * @param {boolean} enabled
   */
  function setSessionMetering(session, enabled) {
    if (!session?.workletNode) return;
    try {
      session.workletNode.port.postMessage({ type: 'set-metering', enabled: enabled === true });
    } catch {}
  }

  function updateSessionMetering() {
    for (const session of sessions) setSessionMetering(session, meteringOn);
  }

  /** @param {any} value */
  function finiteOrNull(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  /** @param {any} data */
  function normalizeMeter(data) {
    if (!data || data.type !== 'meter') return null;
    return {
      integratedLufs: finiteOrNull(data.integratedLufs),
      shortTermLufs: finiteOrNull(data.shortTermLufs),
      momentaryLufs: finiteOrNull(data.momentaryLufs),
      truePeakDb: finiteOrNull(data.truePeakDb),
      appliedGainDb: finiteOrNull(data.appliedGainDb),
      normGainDb: finiteOrNull(data.normGainDb),
      userTrimDb: finiteOrNull(data.userTrimDb),
      targetLufs: finiteOrNull(data.targetLufs),
      ceilingDb: finiteOrNull(data.ceilingDb),
      mode: data.mode === 'level' ? 'level' : 'normalize',
      warm: data.warm === true,
      at: Date.now(),
    };
  }

  /** @param {any} event */
  function noteMeterMessage(event) {
    const meter = normalizeMeter(event && event.data);
    if (!meter) return;
    latestMeter = meter;
    pushControlSignal(METER_SIGNAL, status());
  }

  /** @param {any} mediaElement */
  function watchProgramBoundaries(mediaElement) {
    if (!mediaElement || mediaElement.__tnProgramWatched) return;
    mediaElement.__tnProgramWatched = true;
    try {
      trackElementListener(mediaElement, 'loadstart', () => noteItemBoundary(mediaElement, 'loadstart'));
      trackElementListener(mediaElement, 'emptied', () => {
        markProgramDirty(mediaElement);
        noteItemBoundary(mediaElement, 'emptied');
        activeProgramElements.delete(mediaElement);
        detachMediaElement(mediaElement);
      });
      trackElementListener(mediaElement, 'ended', () => {
        markProgramDirty(mediaElement);
        try { mediaElement.__tnPlaying = false; } catch {}
        activeProgramElements.delete(mediaElement);
        if (activeProgramElements.size === 0) flushPendingProgramSwitch();
        detachMediaElement(mediaElement);
      });
      trackElementListener(mediaElement, 'pause', () => {
        try { mediaElement.__tnPlaying = false; } catch {}
        activeProgramElements.delete(mediaElement);
        if (activeProgramElements.size === 0) flushPendingProgramSwitch();
      });
      trackElementListener(mediaElement, 'play', () => handlePlaybackSignal(mediaElement));
      trackElementListener(mediaElement, 'playing', () => {
        captureTrigger(mediaElement);
        handlePlaybackSignal(mediaElement);
      });
      trackElementListener(mediaElement, 'canplay', () => captureTrigger(mediaElement));
      trackElementListener(mediaElement, 'loadedmetadata', () => {
        captureTrigger(mediaElement);
        noteItemBoundary(mediaElement, 'metadata');
      });
      trackElementListener(mediaElement, 'timeupdate', () => maybeRewindBoundary(mediaElement));
      trackElementListener(mediaElement, 'volumechange', () => {
        updateAudibleGate(mediaElement);
        if (!isAudibleProgramElement(mediaElement)) {
          activeProgramElements.delete(mediaElement);
          return;
        }
        let playing = false;
        try { playing = mediaElement.paused === false && mediaElement.__tnAttached === true; } catch {}
        if (playing) handleElementPlaybackStart(mediaElement, true);
      });
      trackElementListener(mediaElement, 'enterpictureinpicture', () => {
        try { mediaElement.__tnInPiP = true; } catch {}
        updateAudibleGate(mediaElement);
      });
      trackElementListener(mediaElement, 'leavepictureinpicture', () => {
        try { mediaElement.__tnInPiP = false; } catch {}
        updateAudibleGate(mediaElement);
      });
    } catch {}
    observeVisibility(mediaElement);
  }

  /** @param {any} mediaElement */
  function captureTrigger(mediaElement) {
    if (!state.active || !mediaElement || mediaElement.__tnAttached) return;
    void attachMediaElement(mediaElement);
  }

  /**
   * A reused feed element rewinds to ~0 s when the next item starts while its
   * src (a MediaSource blob URL) stays identical. That rewind is the only
   * signal available for the item boundary, so it mints a reset — once per
   * playback, and never for the initial start.
   * @param {any} mediaElement
   */
  function maybeRewindBoundary(mediaElement) {
    if (!mediaElement || !state.active) return;
    let time = 0;
    try { time = Number(mediaElement.currentTime) || 0; } catch { return; }
    if (time > 1) {
      mediaElement.__tnProgressed = true;
      return;
    }
    if (mediaElement.__tnProgressed !== true || time > 0.25) return;
    mediaElement.__tnProgressed = false;
    noteItemBoundary(mediaElement, 'rewind');
  }

  /** @param {any} mediaElement */
  function itemKey(mediaElement) {
    try {
      return String(mediaElement.currentSrc || mediaElement.src || '');
    } catch {
      return '';
    }
  }

  const programElementIds = new WeakMap();
  let nextProgramElementId = 1;

  /** @param {any} mediaElement */
  function programElementKey(mediaElement) {
    try {
      let id = programElementIds.get(mediaElement);
      if (!id) {
        id = nextProgramElementId;
        nextProgramElementId += 1;
        programElementIds.set(mediaElement, id);
      }
      return 'el' + id;
    } catch {
      return 'el?';
    }
  }

  /** @param {any} mediaElement */
  function feedAncestorKey(mediaElement) {
    try {
      let node = mediaElement.parentElement || null;
      let depth = 0;
      while (node && depth < 8) {
        const parts = [];
        if (node.id) parts.push('id=' + node.id);
        const ds = node.dataset || {};
        for (const key of ['itemId', 'feedItemId', 'videoId', 'index']) {
          if (ds[key] !== undefined) parts.push(key + '=' + ds[key]);
        }
        if (typeof node.getAttribute === 'function') {
          if (!node.id) {
            const dataId = node.getAttribute('data-id');
            if (dataId) parts.push('data-id=' + dataId);
          }
          const pos = node.getAttribute('aria-posinset');
          if (pos) parts.push('pos=' + pos);
        }
        if (parts.length > 0) return depth + ':' + parts.join(',');
        node = node.parentElement || null;
        depth += 1;
      }
    } catch {}
    return '';
  }

  /** @param {any} mediaElement */
  function durationClass(mediaElement) {
    try {
      const d = Number(mediaElement.duration);
      if (d === Infinity) return 'live';
      if (!Number.isFinite(d)) return 'unknown';
      return d <= 70 ? 'short' : 'long';
    } catch {
      return 'unknown';
    }
  }

  /** @param {any} mediaElement */
  function isLiveProgramElement(mediaElement) {
    try { return !!mediaElement && mediaElement.duration === Infinity; } catch { return false; }
  }

  /** @param {any} mediaElement */
  function programFingerprint(mediaElement) {
    return [
      programElementKey(mediaElement),
      itemKey(mediaElement),
      feedAncestorKey(mediaElement),
      durationClass(mediaElement),
    ].join('|');
  }

  /**
   * Mint a reset for a new item on this element. Only the element that owns the
   * program resets while other programs are playing, so overlapping players
   * keep one window.
   * @param {any} mediaElement
   * @param {string} [cause]
   */
  function noteItemBoundary(mediaElement, cause) {
    if (!mediaElement) return;
    markProgramDirty(mediaElement);
    const key = programFingerprint(mediaElement);
    const changed = key !== mediaElement.__tnItemKey;
    mediaElement.__tnItemKey = key;
    if (!changed) {
      if (cause === 'attribute' || cause === 'rewind') return;
      if (cause === 'visibility' && activeProgramElement === mediaElement) return;
    }
    requestProgramReset(mediaElement);
  }

  /** @param {any} mediaElement */
  function requestProgramReset(mediaElement) {
    if (!state.active || !mediaElement) return;
    if (!isAudibleProgramElement(mediaElement)) return;
    if (pendingProgramSwitch) return;
    if (!activeProgramElements.has(mediaElement) && activeProgramElements.size > 0) return;
    try { mediaElement.__tnPlaying = true; } catch {}
    mediaElement.__tnProgramDirty = false;
    activeProgramElements.add(mediaElement);
    activeProgramElement = mediaElement;
    currentProgramGeneration += 1;
    broadcastProgramReset(currentProgramGeneration);
  }

  /** @param {any} mediaElement */
  function observeVisibility(mediaElement) {
    if (typeof IntersectionObserver !== 'function') return;
    if (!mediaElement || (mediaElement.__tnVisibilityWatched && visibilityObserver)) return;
    try {
      if (!visibilityObserver) {
        visibilityObserver = new IntersectionObserver((entries) => {
          for (const entry of entries || []) {
            if (!entry) continue;
            const el = entry.target;
            if (!isMediaElement(el)) continue;
            try { /** @type {any} */ (el).__tnIntersecting = entry.isIntersecting === true; } catch {}
            if (!entry.isIntersecting) {
              activeProgramElements.delete(el);
              updateAudibleGate(el);
              continue;
            }
            if (state.active) void attachMediaElement(el);
            updateAudibleGate(el);
            noteItemBoundary(el, 'visibility');
          }
        }, { threshold: 0.25 });
      }
      visibilityObserver.observe(mediaElement);
      mediaElement.__tnVisibilityWatched = true;
    } catch {}
  }

  function rewatchAttachedMediaElements() {
    for (const session of sessions) {
      for (const mediaElement of session.mediaElements) {
        try {
          mediaElement.__tnProgramWatched = false;
        } catch {}
        watchProgramBoundaries(mediaElement);
      }
    }
  }

  /** @param {any} mediaElement */
  function handlePlaybackSignal(mediaElement) {
    if (!mediaElement || hasPendingPlayAttempt(mediaElement)) return;
    handleElementPlaybackStart(mediaElement);
  }

  /** @param {any} mediaElement */
  function markProgramDirty(mediaElement) {
    if (!mediaElement) return;
    try {
      mediaElement.__tnProgramDirty = true;
    } catch {}
  }

  function flushPendingProgramSwitch() {
    if (!state.active || !pendingProgramSwitch) return;
    pendingProgramSwitch = false;
    if (programSwitchTimer) {
      untrackTimeout(programSwitchTimer);
      programSwitchTimer = null;
    }
    if (activeProgramElements.size > 0) activeProgramElement = Array.from(activeProgramElements)[0];
    currentProgramGeneration += 1;
    broadcastProgramReset(currentProgramGeneration);
  }

  /** @param {any} mediaElement */
  function handleElementPlaybackStart(mediaElement, takeover = false) {
    if (!state.active || !mediaElement) return;
    if (mediaElement.__tnWebAudio && !mediaElement.__tnAttached) return;
    if (!isAudibleProgramElement(mediaElement)) {
      updateAudibleGate(mediaElement);
      return;
    }
    updateAudibleGate(mediaElement);
    const wasPlayingElsewhere = !takeover
      && activeProgramElements.size > 0 && !activeProgramElements.has(mediaElement);
    activeProgramElements.add(mediaElement);
    let isNewProgram = false;
    try {
      if (mediaElement !== activeProgramElement) {
        isNewProgram = true;
      } else if (mediaElement.__tnProgramDirty) {
        isNewProgram = true;
      } else {
        isNewProgram = false;
      }
    } catch {
      return;
    }
    if (!isNewProgram) {
      try { mediaElement.__tnPlaying = true; } catch {}
      return;
    }
    try {
      const next = (elementProgramGenerations.get(mediaElement) || 0) + 1;
      elementProgramGenerations.set(mediaElement, next);
      mediaElement.__tnProgramGen = next;
      mediaElement.__tnProgramDirty = false;
      mediaElement.__tnPlaying = true;
    } catch {}
    if (wasPlayingElsewhere) {
      pendingProgramSwitch = true;
      if (!programSwitchTimer) {
        programSwitchTimer = trackTimeout(() => {
          programSwitchTimer = null;
          if (activeProgramElements.size <= 1) flushPendingProgramSwitch();
        }, 250);
      }
      return;
    }
    pendingProgramSwitch = false;
    if (programSwitchTimer) {
      untrackTimeout(programSwitchTimer);
      programSwitchTimer = null;
    }
    currentProgramGeneration += 1;
    activeProgramElement = mediaElement;
    broadcastProgramReset(currentProgramGeneration);
  }

  function broadcastProgramReset(generation) {
    for (const session of sessions) {
      sendProgramResetToSession(session, generation);
    }
  }

  function sendProgramResetToSession(session, generation) {
    if (!session || session.lastResetGeneration === generation) return;
    if (session.workletNode?.port) {
      try {
        session.workletNode.port.postMessage({
          type: 'reset-program', generation, live: isLiveProgramElement(activeProgramElement),
        });
        session.lastResetGeneration = generation;
        if (session.pendingResetGeneration === generation) session.pendingResetGeneration = null;
      } catch {}
      return;
    }
    if (session.lastResetGeneration !== generation) {
      session.pendingResetGeneration = generation;
    }
  }

  function flushPendingProgramReset(session) {
    if (!session?.workletNode?.port) return;
    let target = session.pendingResetGeneration;
    if (target == null && currentProgramGeneration > 0 && session.lastResetGeneration !== currentProgramGeneration) {
      target = currentProgramGeneration;
    }
    if (target == null || session.lastResetGeneration === target) {
      if (session.pendingResetGeneration === target) session.pendingResetGeneration = null;
      return;
    }
    try {
      session.workletNode.port.postMessage({
        type: 'reset-program', generation: target, live: isLiveProgramElement(activeProgramElement),
      });
      session.lastResetGeneration = target;
    } catch {}
    session.pendingResetGeneration = null;
  }

  /** @param {any} mediaElement */
  function armHookGuard(mediaElement, quiet = false) {
    if (mediaElement.__tnGuarding) return;
    guardedMediaElements.add(mediaElement);
    if (!mediaElement.__tnSource) {
      mediaElement.__tnGuardPrevMuted = mediaElement.muted;
      if (!quiet) {
        mediaElement.muted = true;
        mediaElement.__tnGuardMuted = true;
      }
    }
    mediaElement.__tnGuarding = true;
    mediaElement.__tnGuardTimer = trackTimeout(() => restoreHookGuard(mediaElement), HOOK_GUARD_TIMEOUT_MS);
  }

  /** @param {any} mediaElement */
  function restoreHookGuard(mediaElement) {
    if (!mediaElement || !mediaElement.__tnGuarding) return;
    if (mediaElement.__tnGuardTimer) {
      untrackTimeout(mediaElement.__tnGuardTimer);
      mediaElement.__tnGuardTimer = null;
    }
    if (mediaElement.__tnGuardMuted === true
      && mediaElement.muted === true
      && mediaElement.__tnGuardPrevMuted !== undefined) {
      mediaElement.muted = mediaElement.__tnGuardPrevMuted;
    }
    delete mediaElement.__tnGuarding;
    delete mediaElement.__tnGuardPrevMuted;
    delete mediaElement.__tnGuardMuted;
    delete mediaElement.__tnGuardTimer;
    guardedMediaElements.delete(mediaElement);
  }

  function restoreAllHookGuards() {
    for (const mediaElement of Array.from(guardedMediaElements)) {
      restoreHookGuard(mediaElement);
    }
  }

  /** @param {any} mediaElement */
  function detachMediaElement(mediaElement) {
    if (!mediaElement) return;
    unprocessedReasons.delete(mediaElement);
    unmanagedMediaElements.delete(mediaElement);
    blockedCaptureElements.delete(mediaElement);
    suspendedElements.delete(mediaElement);
    try { delete mediaElement.__tnUnprocessedReason; } catch {}
    for (let i = trackedElementListeners.length - 1; i >= 0; i--) {
      const entry = trackedElementListeners[i];
      if (entry.el !== mediaElement) continue;
      try { entry.el.removeEventListener(entry.type, entry.fn); } catch {}
      trackedElementListeners.splice(i, 1);
    }
    try { mediaElement.__tnProgramWatched = false; } catch {}
    if (visibilityObserver && mediaElement.__tnVisibilityWatched) {
      try { visibilityObserver.unobserve(mediaElement); } catch {}
      try { mediaElement.__tnVisibilityWatched = false; } catch {}
    }
    const deferredRetry = mediaElement.__tnDeferredRetry;
    if (deferredRetry) {
      untrackListener(document, 'click', deferredRetry.gestureRetry);
      untrackListener(document, 'pointerdown', deferredRetry.gestureRetry);
      untrackListener(document, 'keydown', deferredRetry.gestureRetry);
      try { delete mediaElement.__tnDeferredRetry; } catch {}
    }
    for (const session of Array.from(sessions)) {
      if (!session.mediaElements.has(mediaElement)) continue;
      session.mediaElements.delete(mediaElement);
      try {
        const cached = elementSources.get(mediaElement);
        const sourceNode = cached && cached.source
          ? cached.source
          : (cached && typeof cached.connect === 'function' ? cached : null);
        if (sourceNode) session.sources.delete(sourceNode);
      } catch {}
      maybeCloseIdleMediaSession(session);
      maybeDisarmAttachedResume();
    }
    try {
      mediaElement.__tnAttached = false;
      mediaElement.__tnGateConnected = false;
    } catch {}
    try {
      deferredCaptureElements.delete(mediaElement);
    } catch {}
  }

  function pruneClosedSessions() {
    for (const session of Array.from(sessions)) {
      try {
        if (session.context.state === 'closed') {
          teardownSession(session);
        }
      } catch {}
    }
  }

  const deferredCaptureElements = new Set();
  function queueDeferredCapture(mediaElement) {
    if (!mediaElement || deferredCaptureElements.has(mediaElement)) return;
    deferredCaptureElements.add(mediaElement);
    const retry = () => {
      if (!deferredCaptureElements.has(mediaElement)) return;
      deferredCaptureElements.delete(mediaElement);
      untrackListener(mediaElement, 'play', retry);
      untrackListener(mediaElement, 'playing', retry);
      if (!state.active) return;
      void attachMediaElement(mediaElement);
    };
    trackElementListener(mediaElement, 'play', retry);
    trackElementListener(mediaElement, 'playing', retry);
    const gestureRetry = () => {
      if (!deferredCaptureElements.has(mediaElement)) {
        untrackListener(document, 'click', gestureRetry);
        untrackListener(document, 'pointerdown', gestureRetry);
        untrackListener(document, 'keydown', gestureRetry);
        return;
      }
      deferredCaptureElements.delete(mediaElement);
      untrackListener(document, 'click', gestureRetry);
      untrackListener(document, 'pointerdown', gestureRetry);
      untrackListener(document, 'keydown', gestureRetry);
      untrackListener(mediaElement, 'play', retry);
      untrackListener(mediaElement, 'playing', retry);
      if (!state.active) return;
      void attachMediaElement(mediaElement);
    };
    trackListener(document, 'click', gestureRetry);
    trackListener(document, 'pointerdown', gestureRetry);
    trackListener(document, 'keydown', gestureRetry);
    try { mediaElement.__tnDeferredRetry = { retry, gestureRetry }; } catch {}
  }

  /**
   * Capture preflight. One MediaElementAudioSourceNode per element, ever, and a
   * cross-origin element without CORS approval yields silence by platform
   * design (Web Audio 1.22.4 Security) — capturing it would be worse than not
   * processing it. Same-origin, blob:/MSE, data:, MediaStream and CORS-approved
   * sources are eligible. Returns '' when capture is safe, else a reason code.
   * @param {any} mediaElement
   * @returns {string}
   */
  function captureBlockReason(mediaElement) {
    if (!mediaElement) return 'unsupported';
    if (mediaElement.__tnWebAudio) return 'page-owned';
    try {
      if (mediaElement.mediaKeys) return 'drm';
    } catch {}
    let srcObject = null;
    try { srcObject = mediaElement.srcObject; } catch { srcObject = null; }
    if (srcObject) return '';
    const raw = String(mediaElement.currentSrc || mediaElement.src || '').trim();
    if (!raw) return '';
    if (/^(blob:|data:|filesystem:|mediastream:)/i.test(raw)) return '';
    /** @type {URL | null} */
    let parsed = null;
    try {
      parsed = new URL(raw, String(location.href || ''));
    } catch {
      return 'unsupported';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'unsupported';
    let pageOrigin = '';
    try { pageOrigin = String(location.origin || ''); } catch { pageOrigin = ''; }
    if (!pageOrigin) {
      try { pageOrigin = new URL(String(location.href || '')).origin; } catch { pageOrigin = ''; }
    }
    if (!pageOrigin) return '';
    if (parsed.origin === pageOrigin) return '';
    let crossOrigin = null;
    try { crossOrigin = mediaElement.crossOrigin; } catch { crossOrigin = null; }
    if (crossOrigin !== null && crossOrigin !== undefined) return '';
    return 'cors-preflight';
  }

  /** @param {any} mediaElement */
  async function attachMediaElement(mediaElement, quiet = false) {
    if (!state.active || !isMediaElement(mediaElement) || mediaElement.__tnAttached) return;
    let cachedEntry = elementSources.get(mediaElement);
    if (!cachedEntry && mediaElement.__tnSource
      && typeof mediaElement.__tnSource.connect === 'function') {
      cachedEntry = { source: mediaElement.__tnSource, session: null };
      elementSources.set(mediaElement, cachedEntry);
    }
    const cachedSource = cachedEntry && cachedEntry.source
      ? cachedEntry.source
      : (cachedEntry && typeof cachedEntry.connect === 'function' ? cachedEntry : null);
    if (cachedSource) {
      watchProgramBoundaries(mediaElement);
      if (/** @type {any} */ (mediaElement).__tnGuarding) return;
      armHookGuard(mediaElement, quiet);
      try {
        const session = await ensureMediaSession();
        if (session && canWireSession(session)) await resumeWithTimeout(session.context, RESUME_TIMEOUT_MS);
        if (!state.active || !session) {
          restoreHookGuard(mediaElement);
          return;
        }
        let owner = session;
        try {
          const s = cachedEntry && cachedEntry.session;
          if (s && sessions.has(s) && s.context && s.context.state !== 'closed' && s.inputNode) {
            owner = s;
          } else {
            try { cachedSource.disconnect(); } catch {}
          }
        } catch {}
        const target = (owner && owner.inputNode) || (session && session.inputNode);
        if (target && (!target.context || target.context.state !== 'closed')) {
          try { cachedSource.connect(target); } catch {}
          try { /** @type {any} */ (mediaElement).__tnGateConnected = true; } catch {}
        } else {
          teardownSession(session);
        }
        try {
          if (owner) {
            owner.sources.add(cachedSource);
            owner.mediaElements.add(mediaElement);
          }
        } catch {}
        restoreHookGuard(mediaElement);
        mediaElement.__tnAttached = true;
        updateAudibleGate(mediaElement);
        ensureAttachedResumeListeners();
        console.log('[hook] media element attached:', mediaElement.tagName, mediaElement.src?.slice(0, 60));
        reportStatus('HOOK_STATUS');
      } catch (e) {
        restoreHookGuard(mediaElement);
        console.error('[hook] attachMediaElement failed:', e.message || e);
        setError(`Attach media failed: ${e.message || e}`);
      }
      return;
    }
    if (mediaElement.__tnWebAudio) markUnprocessed(mediaElement, 'page-owned');
    if (mediaElement.__tnWebAudio) return;
    const blockReason = captureBlockReason(mediaElement);
    if (blockReason) {
      blockedCaptureElements.add(mediaElement);
      markUnprocessed(mediaElement, blockReason);
      return;
    }
    watchProgramBoundaries(mediaElement);
    if (/** @type {any} */ (mediaElement).__tnGuarding) return;
    armHookGuard(mediaElement, quiet);

    try {
      const session = await ensureMediaSession();
      if (session && canWireSession(session)) await resumeWithTimeout(session.context, RESUME_TIMEOUT_MS);
      if (!state.active || !session) {
        restoreHookGuard(mediaElement);
        return;
      }
      if (!session || session.context.state !== 'running') {
        restoreHookGuard(mediaElement);
        try {
          mediaElement.__tnAttached = false;
          suspendedElements.add(mediaElement);
          mediaElement.__tnSuspendReason = 'suspended';
        } catch {}
        emitDebug({ type: 'capture.skip', reason: 'suspended' });
        queueDeferredCapture(mediaElement);
        ensureAttachedResumeListeners();
        return;
      }
      {
        state.internalWiring = true;
        /** @type {MediaElementAudioSourceNode} */
        let source;
        try {
          source = session.context.createMediaElementSource(mediaElement);
        } finally {
          state.internalWiring = false;
        }
        if (canWireSession(session)) {
          try { source.connect(session.inputNode); } catch {}
          try { /** @type {any} */ (mediaElement).__tnGateConnected = true; } catch {}
        } else {
          try { source.disconnect(); } catch {}
          teardownSession(session);
          restoreHookGuard(mediaElement);
          return;
        }
        try {
          /** @type {any} */ (mediaElement).__tnSource = source;
          elementSources.set(mediaElement, { source, session });
        } catch {}
        session.sources.add(source);
        session.captured = true;
      }
      restoreHookGuard(mediaElement);
      mediaElement.__tnAttached = true;
      suspendedElements.delete(mediaElement);
      session.mediaElements.add(mediaElement);
      updateAudibleGate(mediaElement);
      ensureAttachedResumeListeners();
      console.log('[hook] media element attached:', mediaElement.tagName, mediaElement.src?.slice(0, 60));
      reportStatus('HOOK_STATUS');
    } catch (e) {
      restoreHookGuard(mediaElement);
      if (e instanceof DOMException && e.name === 'InvalidStateError') {
        mediaElement.__tnWebAudio = true;
        unmanagedMediaElements.add(mediaElement);
        markUnprocessed(mediaElement, 'page-owned');
        console.log('[hook] media element already connected to another source, left unprocessed');
      } else {
        console.error('[hook] attachMediaElement failed:', e.message || e);
        setError(`Attach media failed: ${e.message || e}`);
      }
    }
  }

  async function recoverAudio() {
    scanExistingContexts();
    pruneClosedSessions();

    for (const session of Array.from(sessions)) {
      if (session.context.state === 'closed') {
        teardownSession(session);
        continue;
      }

      if (canWireSession(session)) await resumeWithTimeout(session.context, RESUME_TIMEOUT_MS);
      if (session.context.state === 'running') {
        session.suspensionRecoveryPending = false;
      }

      if (session.readyResolved && !session.workletNode) {
        attachWorklet(session);
      }
    }

    attachExistingMediaElements(true);
    routeSessions();
    reportStatus('HOOK_STATUS');
  }

  function scheduleRecoveryBurst() {
    if (!state.active || recoveryBurstTimer || recoveryBurstRunning) return;

    recoveryBurstRemaining = RECOVERY_BURST_COUNT;

    const tick = async () => {
      recoveryBurstTimer = null;

      if (!state.active) {
        recoveryBurstRemaining = 0;
        return;
      }

      recoveryBurstRunning = true;
      try {
        await recoverAudio();
      } catch {}
      recoveryBurstRunning = false;

      recoveryBurstRemaining -= 1;
      if (state.active && recoveryBurstRemaining > 0) {
        recoveryBurstTimer = trackTimeout(tick, RECOVERY_BURST_MS);
      } else {
        if (state.active && Array.from(sessions).some((session) => (
          session.suspensionRecoveryPending
          && (session.context.state === 'suspended' || session.context.state === 'interrupted')
        ))) {
          if (state.lastError !== INTERRUPTED_ERROR) {
            setError('Audio context remains suspended. Resume playback to restore audio.');
          }
        }
        recoveryBurstRemaining = 0;
      }
    };

    recoveryBurstTimer = trackTimeout(tick, 0);
  }

  function clearRecoveryBurst() {
    if (recoveryBurstTimer) {
      clearTimeout(recoveryBurstTimer);
      recoveryBurstTimer = null;
    }
    recoveryBurstRemaining = 0;
    recoveryBurstRunning = false;
  }

  function teardownSession(session) {
    try {
      if (session.workletNode) {
        session.workletNode.disconnect();
      }
    } catch {}

    for (const source of Array.from(session.sources)) {
      try { source.disconnect(); } catch {}
    }
    session.sources.clear();
    for (const mediaElement of session.mediaElements) {
      restoreHookGuard(mediaElement);
      try {
        mediaElement.__tnAttached = false;
      } catch {}
    }
    session.mediaElements.clear();

    sessions.delete(session);
    contextSessions.delete(session.context);

    if (mediaSessions.get(document) === session) {
      mediaSessions.delete(document);
    }
    try {
      maybeDisarmAttachedResume();
    } catch {}
  }

  function setError(message) {
    state.lastError = String(message || 'Unknown normalizer error.');
    emitDebug({ type: 'error', code: debugErrorCode(state.lastError) });
    reportStatus('HOOK_ERROR');
  }

  function reportStatus(type) {
    if (type === 'HOOK_STATUS') {
      updateSessionGains();
    }
  }

  function restorePatchedPrototypes() {
    unpatchHistory();
    try {
      AudioNode.prototype.connect = originalConnect;
      delete AudioNode.prototype.__tnConnect;
    } catch {}
    try {
      HTMLMediaElement.prototype.play = originalPlay;
      delete HTMLMediaElement.prototype.__tnPlay;
    } catch {}
    try {
      AudioContext.prototype.createMediaElementSource = originalCreateMediaElementSource;
    } catch {}
    try {
      if (patchedConstructorOriginals.AudioContext) {
        window.AudioContext = patchedConstructorOriginals.AudioContext;
      }
      if (patchedConstructorOriginals.OfflineAudioContext) {
        window.OfflineAudioContext = patchedConstructorOriginals.OfflineAudioContext;
      }
      if (patchedConstructorOriginals.webkitAudioContext) {
        window.webkitAudioContext = patchedConstructorOriginals.webkitAudioContext;
      }
    } catch {}
  }

  function isHookActive() {
    if (!state.active) return false;
    for (const session of sessions) {
      if (session.workletNode && session.context.state !== 'closed') {
        return true;
      }
    }
    return false;
  }

  function isHookProcessing() {
    if (!state.active) return false;
    for (const session of sessions) {
      if (!session.workletNode || session.context.state === 'closed') continue;
      if (session.kind === 'media') {
        if (session.mediaElements.size > 0 && session.sources.size > 0) return true;
        continue;
      }
      return true;
    }
    return false;
  }

  function isMediaElement(node) {
    return node instanceof HTMLMediaElement;
  }

  function normalizeGainDb(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, Math.round(numeric * 2) / 2));
  }

  function normalizeTargetLufs(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return state.targetLufs;
    return Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, Math.round(numeric)));
  }

  function normalizeCeilingDb(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return state.ceilingDb;
    return Math.max(MIN_CEILING_DB, Math.min(MAX_CEILING_DB, Math.round(numeric * 2) / 2));
  }

})();
