(() => {
  const existing = globalThis.__slowedReverbAudioContent;
  const listenerDisposers = [];
  const DEBUG_KEY = 'debugMode';
  const DEBUG_LOG_KEY = 'debugLog';
  const DEBUG_CAP = 500;
  const DEBUG_VIEW = 200;
  const DEBUG_WRITE_MS = 250;

  function runtimeAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  if (existing && typeof existing.refresh === 'function' && runtimeAlive()) {
    existing.refresh();
    return;
  }
  if (existing && typeof existing.retire === 'function') {
    try {
      existing.retire();
    } catch {
    }
  }

  const {
    extractHostname,
    getDefaultSettings,
    isNeutral,
    normalizeSettings,
  } = globalThis.SlowedReverbShared;

  const state = {
    settings: getDefaultSettings(),
    bypass: false,
    eligible: false,
    media: new Map(),
    observer: null,
    safetyPollTimer: null,
    scanQueued: false,
    hookRefreshQueued: false,
    context: null,
    listenersReady: false,
    lifecycleListenersReady: false,
    pageHookReady: false,
    pageHookToken: '',
    pageSongId: null,
    pageSongPushed: false,
    pageSongHref: null,
    lastActionsSongKey: null,
    lastTrustedSliderAt: 0,
    songPushSeq: 0,
    lastAppliedBuildSequence: null,
    songQuerySeq: 0,
    pendingSongQuery: null,
    identityPlayed: false,
    pendingSourceChange: false,
    suspendedSongId: null,
    suspendedElement: null,
    lastError: '',
    workletLoaded: false,
    workletRetryCount: 0,
    workletLastRetry: 0,
    lastNonzeroIntensity: 0,
    retired: false,
    debugMode: false,
    debugLog: [],
    debugWriteTimer: null,
    lastNavigationAt: 0,
  };

  globalThis.__slowedReverbAudioContent = {
    refresh() {
      queueScan();
      void bootstrap(false);
    },
    __testGetHookToken() {
      return state.pageHookToken;
    },
    __testIsHookReady() {
      return state.pageHookReady;
    },
    __testSetHookReady(value) {
      state.pageHookReady = Boolean(value);
    },
    __testIsRetired() {
      return state.retired;
    },
    __testDebugEntries() {
      return state.debugLog.slice();
    },
    __testDebugLines() {
      return formatDebugLines(state.debugLog);
    },
    __testDebugRecord(event, detail) {
      debugRecord('test', event, detail);
    },
    retire() {
      if (state.retired) return;
      state.retired = true;
      disposeGlobalListeners();
      clearSafetyPoll();
      stopRateWatchdog();
      stopPlayerActions();
      if (recoveryTimer) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
      }
      if (state.observer) {
        try {
          state.observer.disconnect();
        } catch {
        }
        state.observer = null;
      }
      for (const controller of [...state.media.values()]) {
        try {
          teardownController(controller, true, state.context, 'retire');
        } catch {
        }
      }
      state.media.clear();
      if (state.context) {
        try {
          void state.context.close();
        } catch {
        }
        state.context = null;
        state.workletLoaded = false;
      }
    },
  };

  void bootstrap(true);

  async function requestRuntimeState() {
    let runtime = await chrome.runtime.sendMessage({ type: 'GET_TAB_RUNTIME_STATE' });
    if (runtime?.ok === false && runtime.error === 'stale') {
      runtime = await chrome.runtime.sendMessage({ type: 'GET_TAB_RUNTIME_STATE' });
    }
    return runtime;
  }

  async function bootstrap(ensureHooks) {
    mintPageHookToken();
    void loadDebugMode();
    ensureDebugListener();
    ensureGlobalListeners();
    ensureLifecycleListeners();
    ensureObserver();
    if (ensureHooks) {
      void requestHookRefresh('bootstrap');
    }
    queueScan();

    try {
      const runtime = await requestRuntimeState();
      applyRuntimeState(runtime);
    } catch {
      debugRecord('cs', 'error', 'runtime_unavailable');
      state.lastError = 'Runtime unavailable.';
      queueRecovery('bootstrap');
      syncAllMedia();
    }
  }

  function listenerScope() {
    const doc = globalThis.document;
    const win = globalThis.window;
    return {
      document: {
        addEventListener: (type, fn, options) => addGlobalListener(doc, type, fn, options),
        get visibilityState() {
          return doc.visibilityState;
        },
      },
      window: {
        addEventListener: (type, fn, options) => addGlobalListener(win, type, fn, options),
      },
      realWindow: win,
    };
  }

  function addGlobalListener(target, type, fn, options) {
    if (state.retired) return;
    const guarded = (event) => (state.retired ? undefined : fn(event));
    target.addEventListener(type, guarded, options);
    listenerDisposers.push(() => {
      try {
        target.removeEventListener(type, guarded, options);
      } catch {
      }
    });
  }

  function addRuntimeListener(fn) {
    if (state.retired) return;
    const onMessage = chrome.runtime.onMessage;
    const guarded = (message, sender, sendResponse) =>
      state.retired ? false : fn(message, sender, sendResponse);
    onMessage.addListener(guarded);
    listenerDisposers.push(() => {
      try {
        if (typeof onMessage.removeListener === 'function') onMessage.removeListener(guarded);
      } catch {
      }
    });
  }

  function disposeGlobalListeners() {
    for (const dispose of listenerDisposers.splice(0)) dispose();
  }

  function ensureGlobalListeners() {
    if (state.listenersReady) return;

    const { document, window } = listenerScope();

    addRuntimeListener((message, _sender, sendResponse) => {
      if (message?.type === 'SLRA_PAGE_REVIVE') {
        queueRecovery(message.reason || 'page-hook');
        sendResponse({ ok: true });
        return false;
      }

      if (message?.type === 'APPLY_TAB_STATE') {
        applyRuntimeState(message);
        sendResponse({ ok: true });
        return false;
      }

      if (message?.type === 'APPLY_LIVE_SETTINGS') {
        state.settings = normalizeSettings({ ...state.settings, ...message.settings });
        if (state.settings.reverbIntensity > 0) {
          state.lastNonzeroIntensity = state.settings.reverbIntensity;
        }
        state.lastError = '';
        resetAllAttachBudgets();
        syncAllMedia();
        sendResponse({ ok: true, settings: state.settings, status: getLiveStatus() });
        return false;
      }

      if (message?.type === 'GET_LIVE_STATUS') {
        sendResponse(getLiveStatus());
        return false;
      }

      if (message?.type === 'TOGGLE_CHANGED') {
        applyRuntimeState({ ...message, bypass: !message.enabled, eligible: state.eligible, settings: undefined });
        sendResponse({ ok: true });
        return false;
      }

      return false;
    });

    document.addEventListener('play', (event) => {
      const media = event.target;
      if (!(media instanceof HTMLMediaElement)) return;
      const controller = trackMedia(media);
      if (!resetAttachBudget(controller, false, 'play')) return;
      resetMuteDampener(controller);
      state.workletRetryCount = 0;
      syncMediaController(controller);
      const generation = controller.generation;
      void resumeContext().then(() => {
        if (generation !== controller.generation) return;
        syncMediaController(controller);
      });
    }, true);

    document.addEventListener('playing', (event) => {
      const media = event.target;
      if (!(media instanceof HTMLMediaElement)) return;
      if (!resetAttachBudget(trackMedia(media), false, 'play')) return;
      const staleController = state.media.get(media);
      const playingGeneration = staleController ? staleController.generation : 0;
      void resumeContext().then(() => {
        const current = state.media.get(media);
        if (!current || playingGeneration !== current.generation) return;
        syncMediaController(current);
      });
    }, true);

    ['pointerdown', 'keydown', 'mousedown', 'touchstart'].forEach((eventName) => {
      window.addEventListener(eventName, () => {
        void resumeContext().then(() => {
          syncAllMedia();
        });
      }, { passive: true, capture: true });
    });

    document.addEventListener('timeupdate', (event) => {
      const target = event && event.target;
      if (!(target instanceof HTMLMediaElement)) return;
      if (Number(target.currentTime) > 0.5) state.identityPlayed = true;
    }, true);

    ['loadedmetadata', 'emptied'].forEach((eventName) => {
      document.addEventListener(eventName, (event) => {
        const target = event && event.target;
        if (!(target instanceof HTMLMediaElement)) return;
        if (state.identityPlayed && state.pageSongId !== null) {
          state.pendingSourceChange = true;
          state.suspendedSongId = state.pageSongId;
          state.suspendedElement = target;
          suspendPlayerSongIdentity();
        }
        if (!requestSongIdentity() && state.pendingSourceChange) {
          invalidatePlayerSongIdentity();
        }
      }, true);
    });
    window.addEventListener('yt-navigate-finish', () => {
      requestSongIdentity();
      reassertPlaybackRates();
    }, true);
    window.addEventListener('yt-player-updated', () => requestSongIdentity(), true);

    ['input', 'change'].forEach((eventName) => {
      document.addEventListener(eventName, (event) => {
        if (!event || event.isTrusted !== true) return;
        if (isVolumeSliderEvent(event.target)) state.lastTrustedSliderAt = Date.now();
      }, true);
    });

    document.addEventListener('pause', () => {
      queueMicrotask(() => {
        try {
          maybeSuspendContext();
        } catch {
        }
      });
    }, true);

    state.listenersReady = true;
  }

  function ensureLifecycleListeners() {
    if (state.lifecycleListenersReady) return;

    const { document, window, realWindow } = listenerScope();

    const revive = (reason) => {
      invalidateMediaLookup();
      queueRecovery(reason);
    };

    window.addEventListener('pageshow', () => revive('pageshow'), { passive: true });
    window.addEventListener('focus', () => revive('focus'), { passive: true });
    window.addEventListener('popstate', () => revive('popstate'), { passive: true });
    window.addEventListener('hashchange', () => revive('hashchange'), { passive: true });
    window.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') revive('visibilitychange');
    }, { passive: true });

    window.addEventListener('pagehide', () => {
      clearSafetyPoll();
      stopRateWatchdog();
      try {
        maybeSuspendContext();
      } catch {
      }
    }, { passive: true });

    window.addEventListener('message', (event) => {
      const window = realWindow;
      if (event.source !== window) return;
      try {
        if (event.origin !== location.origin) return;
      } catch {
        return;
      }
      const data = event.data;
      if (!data || data.__slra !== true) return;

      if (data.type === 'SLRA_PAGE_REVIVE') {
        const now = Date.now();
        if (now - lastPageMessageRecovery >= 1000) {
          lastPageMessageRecovery = now;
          queueRecovery(data.reason || 'page-hook');
        }
      }

      if (data.type === 'SLRA_PAGE_HOOK_READY') {
        if (typeof data.token !== 'string' || data.token.length === 0) return;
        if (data.token !== state.pageHookToken) return;
        state.pageHookReady = true;
      }

      if (data.type === 'SLRA_SONG') {
        if (typeof data.token !== 'string' || data.token.length === 0) return;
        if (data.token !== state.pageHookToken) return;
        state.songPushSeq += 1;
        const pushedId = typeof data.videoId === 'string' && data.videoId !== '' ? data.videoId : null;
        const pushedHref = typeof data.href === 'string' && data.href !== '' ? data.href : location.href;
        if (state.pendingSourceChange) {
          if (pushedId === state.suspendedSongId) {
            if (!state.pageSongPushed && pushedId !== null) {
              state.pageSongId = pushedId;
              state.pageSongHref = pushedHref;
              state.pageSongPushed = true;
              state.suspendedElement = currentMediaForPlayerActions();
            }
            if (!sameSongSourceConfirmed(pushedId, pushedHref)) {
              invalidatePlayerSongIdentity();
              return;
            }
          } else if (pushedId === null) {
            invalidatePlayerSongIdentity();
            return;
          }
          state.pendingSourceChange = false;
          state.suspendedSongId = null;
          state.suspendedElement = null;
        }
        if (pushedId !== state.pageSongId) state.identityPlayed = false;
        state.pageSongPushed = true;
        state.pageSongId = pushedId;
        state.pageSongHref = pushedHref;
        pushSongToActions(state.pageSongId, state.pageSongHref);
      }

      if (data.type === 'SLRA_SONG_STATE') {
        if (typeof data.token !== 'string' || data.token.length === 0) return;
        if (data.token !== state.pageHookToken) return;
        const pending = state.pendingSongQuery;
        if (!pending || data.id !== pending.id) return;
        clearTimeout(pending.timer);
        state.pendingSongQuery = null;
        if (state.songPushSeq !== pending.pushSeq) {
          if (state.pageSongId !== null) confirmSongToActions(state.pageSongId, state.pageSongHref);
          return;
        }
        if (typeof data.videoId === 'string' && data.videoId !== '') {
          if (state.pendingSourceChange && data.videoId === state.suspendedSongId) {
            if (!sameSongSourceConfirmed(data.videoId, data.href)) {
              invalidatePlayerSongIdentity();
              return;
            }
          }
          state.pendingSourceChange = false;
          state.suspendedSongId = null;
          state.suspendedElement = null;
          if (!(state.pageSongPushed && state.pageSongId === data.videoId)) {
            state.identityPlayed = false;
            state.pageSongHref = typeof data.href === 'string' && data.href !== '' ? data.href : location.href;
          }
          state.pageSongPushed = true;
          state.pageSongId = data.videoId;
          confirmSongToActions(state.pageSongId, state.pageSongHref);
          return;
        }
        invalidatePlayerSongIdentity();
        return;
      }

      if (data.type === 'SLRA_VOLUME_STATE') {
        if (typeof data.token !== 'string' || data.token.length === 0) return;
        if (data.token !== state.pageHookToken) return;
        if (data.applied === true) settleAttachedVolume();
        resolvePageVolume(data.id, {
          volume: data.volume,
          applied: data.applied === true,
          source: data.source || 'none',
        });
        if ((data.id === undefined || data.id === null) && data.source === 'player') {
          const pushed = Number(data.volume);
          if (Number.isFinite(pushed)) {
            settleAttachedVolume();
            if (playerActions) {
              try {
                playerActions.setPlayerVolume(pushed, { user: isUserSliderPush(data) });
              } catch {
              }
            }
          }
        }
      }
    });

    ['yt-navigate-start', 'yt-navigate-finish', 'yt-page-data-updated', 'spfdone'].forEach((eventName) => {
      window.addEventListener(eventName, () => {
        if (eventName === 'yt-navigate-start' || eventName === 'yt-navigate-finish') state.lastNavigationAt = Date.now();
        if (eventName === 'yt-navigate-start') state.lastActionsSongKey = null;
        revive(eventName);
      }, true);
    });

    state.lifecycleListenersReady = true;
  }

  function ensureObserver() {
    if (state.observer) return;

    state.observer = new MutationObserver((records) => {
      if (!isMediaMutation(records)) return;
      queueScan();
    });

    const root = document.documentElement || document;
    state.observer.observe(root, { childList: true, subtree: true });
    ensureSafetyPoll();
  }

  const MEDIA_HOST_SELECTOR = '#movie_player,ytmusic-player-bar,ytmusic-player,ytd-player,ytd-app,[data-slra-media-host]';

  function isMediaNode(node) {
    if (!node || node.nodeType === 3 || node.nodeType === 8) return false;
    if (node instanceof HTMLMediaElement) return true;
    const tag = node.tagName;
    if (typeof tag === 'string') {
      const upper = tag.toUpperCase();
      if (upper === 'VIDEO' || upper === 'AUDIO') return true;
    }
    try {
      if (typeof node.matches === 'function' && !node.matches(MEDIA_HOST_SELECTOR)) return false;
      if (typeof node.querySelector === 'function' && node.querySelector('audio,video') !== null) return true;
      if (typeof node.querySelectorAll === 'function' && node.querySelectorAll('audio,video').length > 0) return true;
    } catch {
      return false;
    }
    return false;
  }

  function isMediaMutation(records) {
    for (const record of records || []) {
      for (const node of record.addedNodes || []) {
        if (isMediaNode(node)) return true;
      }
      for (const node of record.removedNodes || []) {
        if (isMediaNode(node)) return true;
      }
    }
    return false;
  }

  function ensureSafetyPoll() {
    if (state.safetyPollTimer !== null) return;
    state.safetyPollTimer = setInterval(() => {
      queueScan('safety');
    }, 5000);
  }

  function clearSafetyPoll() {
    if (state.safetyPollTimer !== null) {
      clearInterval(state.safetyPollTimer);
      state.safetyPollTimer = null;
    }
  }

  function workletUrl() {
    try {
      return chrome.runtime.getURL('dattorro-worklet.js');
    } catch {
      return '';
    }
  }

  function mintPageHookToken() {
    let token = '';
    try {
      const bytes = new Uint8Array(16);
      if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        globalThis.crypto.getRandomValues(bytes);
        token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch {
      token = '';
    }
    if (!token) {
      token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
    state.pageHookToken = token;
    writePageHookToken(token);
    return token;

  function writePageHookToken(token) {
    let wrote = false;
    try {
      const root = document && document.documentElement;
      if (root && root.dataset) {
        root.dataset.slraToken = token;
        wrote = true;
      }
    } catch {
    }
    if (wrote || state.retired) return;
    setTimeout(() => writePageHookToken(token), 50);
  }
  }

  function maybeSuspendContext() {
    if (!state.context || state.context.state !== 'running') return;
    if (typeof state.context.suspend !== 'function') return;
    for (const controller of state.media.values()) {
      if (controller.media && !controller.media.paused && !controller.media.ended) {
        return;
      }
    }
    try {
      void Promise.resolve(state.context.suspend()).catch(() => {
      });
    } catch {
    }
  }

  function applyRuntimeState(runtime) {
    if (runtime && runtime.ok === false) return;
    if (runtime?.siteKey && runtime.siteKey !== extractHostname(location.href)) return;
    const buildSequence = runtime?.buildSequence;
    if (typeof buildSequence === 'number' && Number.isFinite(buildSequence)) {
      if (state.lastAppliedBuildSequence !== null && buildSequence < state.lastAppliedBuildSequence) return;
      state.lastAppliedBuildSequence = buildSequence;
    }
    state.eligible = Boolean(runtime?.eligible !== false);
    state.bypass = Boolean(runtime?.bypass);
    if (runtime?.settings !== undefined) {
      state.settings = normalizeSettings(runtime.settings);
      if (state.settings.reverbIntensity > 0) {
        state.lastNonzeroIntensity = state.settings.reverbIntensity;
      }
    }
    state.lastError = '';
    resetAllAttachBudgets();
    syncAllMedia();
    restoreStoredVolume();
  }

  /**
   * The wheel volume is remembered in this site's settings. Applying it is the
   * controller's job (it waits for the first playback start); here we only hand
   * it the stored number, once per document, and only when a controller exists
   * to take it - a number dropped before that is a number lost.
   */
  function restoreStoredVolume() {
    if (volumeRestoreSeeded) return;
    const stored = state.settings ? state.settings.volume : null;
    if (!Number.isFinite(stored)) return;
    if (!playerActions || typeof playerActions.restoreVolume !== 'function') return;
    volumeRestoreSeeded = true;
    try {
      playerActions.restoreVolume(stored);
    } catch {
    }
  }

  function isAudible(controller) {
    return Boolean(controller && controller.attached && !controller.fallback);
  }

  const captureBlockCache = new WeakMap();

  function captureBlockReason(media) {
    if (!media) return 'unsupported';
    let source = '';
    let crossOrigin = null;
    try { source = String(media.currentSrc || media.src || ''); } catch { source = ''; }
    try { crossOrigin = media.crossOrigin; } catch { crossOrigin = null; }
    const signature = source + '\u0000' + String(crossOrigin);
    const cached = captureBlockCache.get(media);
    if (cached && cached.signature === signature) return cached.reason;
    let reason = '';
    if (source) {
      let pageHref = '';
      try { pageHref = String((globalThis.location && globalThis.location.href) || ''); } catch { pageHref = ''; }
      let parsed;
      try { parsed = new URL(source, pageHref || 'https://music.youtube.com/'); } catch { parsed = null; }
      if (parsed) {
        const local = parsed.protocol === 'blob:' || parsed.protocol === 'data:'
          || parsed.protocol === 'mediastream:' || parsed.origin === 'null';
        let pageOrigin = '';
        try { pageOrigin = new URL(pageHref).origin; } catch { pageOrigin = ''; }
        const remote = !local && Boolean(pageOrigin) && parsed.origin !== pageOrigin;
        if (remote && (crossOrigin === null || crossOrigin === undefined)) reason = 'cors-preflight';
      }
    }
    captureBlockCache.set(media, { signature, reason });
    return reason;
  }

  function isProtectedMedia(media) {
    try {
      return Boolean(media && (media.mediaKeys || (typeof media.encrypted === 'function' && media.encrypted())));
    } catch {
      return false;
    }
  }

  function stopTracks(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch {}
    }
  }

  function clearTrackWatchers(controller) {
    if (!controller) return;
    for (const watcher of controller.trackWatchers || []) {
      try { watcher.track.removeEventListener('mute', watcher.onMute); } catch {}
      try { watcher.track.removeEventListener('unmute', watcher.onUnmute); } catch {}
    }
    controller.trackWatchers = [];
  }

  function watchTrackState(controller, stream) {
    clearTrackWatchers(controller);
    if (!stream || typeof stream.getAudioTracks !== 'function') return;
    for (const track of stream.getAudioTracks()) {
      if (!track || typeof track.addEventListener !== 'function') continue;
      const onMute = () => {
        if (state.retired || controller.trackMuted) return;
        controller.trackMuted = true;
        if (controller.masterGain) rampToZero(controller.masterGain.gain);
        enterFallback(controller, false, true);
        debugRecord('cs', 'track.mute', '');
        queueCriticalRecovery('track-muted');
      };
      const onUnmute = () => {
        if (state.retired || !controller.trackMuted) return;
        controller.trackMuted = false;
        clearTrackWatchers(controller);
        stopTracks(stream);
        resetAttachBudget(controller, true);
        queueCriticalRecovery('track-unmute');
      };
      try {
        track.addEventListener('mute', onMute);
        track.addEventListener('unmute', onUnmute);
        controller.trackWatchers.push({ track, onMute, onUnmute });
      } catch {}
    }
  }

  function enterFallback(controller, terminal = false, keepTracks = false, reason = '') {
    if (!controller || controller.teardownPending) return;
    if (!keepTracks) clearTrackWatchers(controller);
    if (controller.attached || controller.source || controller.dryGain || controller.reverbCompGain || controller.masterGain || controller.limiter || controller.dattorroNode) {
      bumpGeneration(controller);
      disconnectNode(controller.source);
      disconnectNode(controller.dryGain);
      disconnectNode(controller.reverbCompGain);
      disconnectNode(controller.masterGain);
      disconnectNode(controller.limiter);
      disconnectNode(controller.dattorroNode);
      if (controller.stream && !keepTracks) stopTracks(controller.stream);
      controller.attached = false;
      controller.attachedSrc = '';
      controller.sourceStale = false;
      controller.lastPostedParams = null;
      if (!keepTracks) controller.stream = null;
      controller.source = null;
      controller.dryGain = null;
      controller.reverbCompGain = null;
      controller.masterGain = null;
      controller.limiter = null;
      controller.dattorroNode = null;
    }
    controller.fallback = true;
    controller.fallbackTerminal = Boolean(terminal);
    controller.fallbackReason = terminal ? (reason || 'terminal') : '';
    controller.failed = false;
    state.lastError = '';
    writeIntendedRate(controller, state.settings.slow, state.settings.lockPitch);
    setMuted(controller, false);
    debugRecord('cs', 'fallback', 'rate');
  }

  function exitFallback(controller) {
    if (!controller) return;
    controller.fallbackTerminal = false;
    controller.fallbackReason = '';
    if (!controller.fallback) return;
    controller.fallback = false;
    writeIntendedRate(controller, 1, false);
  }

  function settingsAreNeutral() {
    return state.settings.slow === 1 && state.settings.reverbIntensity === 0;
  }

  function debugDetail(value) {
    const text = typeof value === 'string' ? value : String(value);
    return text.replace(/[\r\n\t]/g, ' ').slice(0, 60);
  }

  function debugRecord(src, event, detail) {
    if (!state.debugMode || state.retired) return;
    state.debugLog.push({ ts: Date.now(), src, event, detail: debugDetail(detail || '') });
    if (state.debugLog.length > DEBUG_CAP) state.debugLog.splice(0, state.debugLog.length - DEBUG_CAP);
    if (state.debugWriteTimer !== null) return;
    state.debugWriteTimer = setTimeout(() => {
      state.debugWriteTimer = null;
      flushDebugLog();
    }, DEBUG_WRITE_MS);
  }

  function flushDebugLog() {
    if (!state.debugMode) return;
    try {
      void Promise.resolve(chrome.storage.local.set({ [DEBUG_LOG_KEY]: state.debugLog.slice(-DEBUG_CAP) })).catch(() => {});
    } catch {
    }
  }

  async function loadDebugMode() {
    try {
      const stored = await chrome.storage.local.get(DEBUG_KEY);
      state.debugMode = Boolean(stored && stored[DEBUG_KEY]);
    } catch {
    }
  }

  function ensureDebugListener() {
    try {
      if (!chrome.storage || !chrome.storage.onChanged) return;
      const handler = (changes, area) => {
        if (area !== 'local' || !changes || !changes[DEBUG_KEY]) return;
        state.debugMode = Boolean(changes[DEBUG_KEY].newValue);
        if (!state.debugMode) {
          if (state.debugWriteTimer !== null) clearTimeout(state.debugWriteTimer);
          state.debugWriteTimer = null;
          state.debugLog = [];
        }
      };
      chrome.storage.onChanged.addListener(handler);
      listenerDisposers.push(() => {
        try { chrome.storage.onChanged.removeListener(handler); } catch {}
      });
    } catch {
    }
  }

  function setMuted(controller, value) {
    const media = controller && controller.media;
    if (!media) return;
    const before = media.muted;
    media.muted = value;
    if (before !== media.muted) debugRecord('cs', value ? 'media.mute' : 'media.unmute', '');
  }

  function formatDebugLines(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.slice(-DEBUG_VIEW).map((entry) => {
      const stamp = Number(entry && entry.ts);
      const iso = Number.isFinite(stamp) ? new Date(stamp).toISOString() : '';
      const src = typeof entry.src === 'string' ? entry.src : '';
      const event = typeof entry.event === 'string' ? entry.event : '';
      const detail = typeof entry.detail === 'string' ? entry.detail : '';
      return [iso, src, event, detail].filter(Boolean).join(' ');
    });
  }

  function bumpGeneration(controller) {
    if (!controller) return;
    controller.generation = (controller.generation || 0) + 1;
  }

  function queueScan(origin) {
    if (state.retired || state.scanQueued) return;
    state.scanQueued = true;
    queueMicrotask(() => {
      state.scanQueued = false;
      scanMediaElements();
      syncAllMedia(0, origin);
    });
  }

  let recoveryTimer = null;
  let rateWatchdogTimer = null;
  let lastPageMessageRecovery = 0;

  const VOLUME_REPLY_TIMEOUT_MS = 500;
  const MASTER_RAMP_SECONDS = 0.008;
  const TEARDOWN_RAMP_MARGIN_MS = 4;
  const TEARDOWN_RAMP_WAIT_MS = Math.ceil(MASTER_RAMP_SECONDS * 1000) + TEARDOWN_RAMP_MARGIN_MS;
  let playerActions = null;
  let volumeRequestSeq = 0;
  let volumeRestoreSeeded = false;
  const pendingVolumeRequests = new Map();

  function requestVolumeUiSync(percent) {
    const token = state.pageHookToken;
    if (!token) return;
    try {
      window.postMessage({ __slra: true, type: 'SLRA_SYNC_VOLUME_UI', token, percent }, '*');
    } catch {
    }
  }

  const SONG_QUERY_TIMEOUT_MS = 1000;

  function suspendPlayerSongIdentity() {
    if (playerActions && typeof playerActions.suspendSongIdentity === 'function') {
      try {
        playerActions.suspendSongIdentity();
      } catch {
      }
    }
  }

  function songIdFromHref(href) {
    try {
      const parsed = new URL(String(href === undefined || href === null ? '' : href));
      const id = parsed.searchParams.get('v');
      return typeof id === 'string' && id !== '' ? id : null;
    } catch {
      return null;
    }
  }

  function pushSongToActions(id, href) {
    if (!playerActions) return;
    const key = String(id === null || id === undefined ? '' : id) + '\u0000' + String(href || '');
    if (state.lastActionsSongKey === key) return;
    state.lastActionsSongKey = key;
    playerActions.setSongId(id, href);
  }

  function confirmSongToActions(id, href) {
    if (!playerActions) return;
    state.lastActionsSongKey = String(id === null || id === undefined ? '' : id) + '\u0000' + String(href || '');
    playerActions.setSongId(id, href);
  }

  function sameSongSourceConfirmed(id, href) {
    if (typeof id !== 'string' || id === '') return false;
    if (!(state.pageSongPushed && state.pageSongId === id)) return false;
    if (songIdFromHref(location.href) !== id) return false;
    if (songIdFromHref(href) !== id) return false;
    const element = state.suspendedElement;
    if (!element || !(element instanceof HTMLMediaElement) || !element.isConnected) return false;
    return currentMediaForPlayerActions() === element;
  }

  function invalidatePlayerSongIdentity() {
    state.pageSongPushed = false;
    state.pageSongId = null;
    state.pageSongHref = null;
    state.suspendedElement = null;
    if (playerActions && typeof playerActions.invalidateSongIdentity === 'function') {
      try {
        playerActions.invalidateSongIdentity();
      } catch {
      }
    }
  }

  function requestSongIdentity() {
    if (!state.pageSongPushed || !state.pageHookReady) return false;
    const token = state.pageHookToken;
    if (!token) return false;
    const id = ++state.songQuerySeq;
    if (state.pendingSongQuery && state.pendingSongQuery.timer) {
      clearTimeout(state.pendingSongQuery.timer);
    }
    const timer = setTimeout(() => {
      if (!state.pendingSongQuery || state.pendingSongQuery.id !== id) return;
      state.pendingSongQuery = null;
      invalidatePlayerSongIdentity();
    }, SONG_QUERY_TIMEOUT_MS);
    state.pendingSongQuery = { id, pushSeq: state.songPushSeq, timer };
    suspendPlayerSongIdentity();
    try {
      window.postMessage({ __slra: true, type: 'SLRA_QUERY_SONG', id, token }, '*');
      return true;
    } catch {
      return false;
    }
  }

  const USER_PUSH_WINDOW_MS = 3000;
  const VOLUME_SLIDER_SELECTOR = '#volume-slider, #expand-volume-slider';

  function isVolumeSliderEvent(target) {
    try {
      if (!target || typeof target.closest !== 'function') return false;
      return Boolean(target.closest(VOLUME_SLIDER_SELECTOR));
    } catch {
      return false;
    }
  }

  function isUserSliderPush(data) {
    if (!data || data.reason !== 'slider') return false;
    return Date.now() - state.lastTrustedSliderAt <= USER_PUSH_WINDOW_MS;
  }

  function resolvePageVolume(id, reply) {
    const pending = pendingVolumeRequests.get(id);
    if (!pending) return;
    pendingVolumeRequests.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(reply);
  }

  function requestPageVolume(percent) {
    const token = state.pageHookToken;
    if (!token) return Promise.resolve({ volume: null, applied: false, source: 'none' });
    return new Promise((resolve) => {
      const id = ++volumeRequestSeq;
      const timer = setTimeout(() => {
        if (!pendingVolumeRequests.has(id)) return;
        pendingVolumeRequests.delete(id);
        resolve({ volume: null, applied: false, source: 'none' });
      }, VOLUME_REPLY_TIMEOUT_MS);
      pendingVolumeRequests.set(id, { resolve, timer });
      let keepAttachedMuted = false;
      if (!settingsAreNeutral()) {
        for (const controller of state.media.values()) {
          if (controller.attached && !controller.failed) {
            keepAttachedMuted = true;
            break;
          }
        }
      }
      const message = { __slra: true, type: 'SLRA_SET_VOLUME', id, token, percent, keepMuted: keepAttachedMuted ? true : false };
      try {
        window.postMessage(message, '*');
      } catch {
        pendingVolumeRequests.delete(id);
        clearTimeout(timer);
        resolve({ volume: null, applied: false, source: 'none' });
      }
    });
  }

  /**
   * Persists the wheel volume. The patch carries only `volume`, so the worker
   * must merge it over the stored object; a wheel scroll never rewrites slow or
   * reverb. The shared normalizer clamps it, and the local cache follows.
   */
  function savePlayerVolume(percent) {
    const value = Number(percent);
    if (!Number.isFinite(value)) return Promise.resolve({ ok: false, error: 'invalid_volume' });
    const clamped = Math.min(100, Math.max(0, Math.round(value)));
    const delta = Math.round(value - Number(state.settings.volume || 0));
    state.settings = normalizeSettings({ ...state.settings, volume: clamped });
    try {
      const reply = chrome.runtime.sendMessage({
        type: 'SET_SITE_SETTINGS',
        siteKey: extractHostname(location.href),
        settings: { volume: clamped },
      });
      void Promise.resolve(reply).then((result) => {
        debugRecord('cs', 'wheel.volume', 'delta=' + delta + '/result=' + (result && result.ok === true ? 'ok' : 'fail'));
      }, () => {
        debugRecord('cs', 'wheel.volume', 'delta=' + delta + '/result=fail');
      });
      return reply;
    } catch {
      return Promise.resolve({ ok: false, error: 'runtime_unavailable' });
    }
  }

  /**
   * Persists the lock-pitch flag on the same SET_SITE_SETTINGS patch path as
   * the wheel volume, and re-applies rate and pitch before the worker replies.
   */
  function saveLockPitch(enabled) {
    const value = Boolean(enabled);
    state.settings = normalizeSettings({ ...state.settings, lockPitch: value });
    resetAllAttachBudgets();
    syncAllMedia();
    try {
      return chrome.runtime.sendMessage({
        type: 'SET_SITE_SETTINGS',
        siteKey: extractHostname(location.href),
        settings: { lockPitch: value },
      });
    } catch {
      return Promise.resolve({ ok: false, error: 'runtime_unavailable' });
    }
  }

  function mediaVisible(media) {
    try {
      if (typeof media.getClientRects === 'function' && media.getClientRects().length > 0) return true;
      if (typeof media.getBoundingClientRect === 'function' && media.getBoundingClientRect().width > 0) return true;
      if (media.offsetParent !== undefined && media.offsetParent !== null) return true;
    } catch {
    }
    return false;
  }

  const MEDIA_LOOKUP_THROTTLE_MS = 500;

  const mediaLookup = { media: null, lastFallbackAt: 0 };

  function invalidateMediaLookup() {
    mediaLookup.media = null;
    mediaLookup.lastFallbackAt = 0;
  }

  function trackedMediaWithoutLayout() {
    let attached = null;
    let connected = null;
    for (const [media, controller] of state.media.entries()) {
      if (!media.isConnected) continue;
      if (!connected) connected = media;
      if (controller.attached && !attached) attached = media;
    }
    return attached || connected;
  }

  function resolveMediaForPlayerActions() {
    let attached = null;
    let connected = null;
    let visible = null;
    for (const [media, controller] of state.media.entries()) {
      if (!media.isConnected) continue;
      if (!connected) connected = media;
      if (controller.attached && !attached) attached = media;
      if (!mediaVisible(media)) continue;
      if (controller.attached) return media;
      if (!visible) visible = media;
    }
    if (visible) return visible;
    if (attached) return attached;
    if (connected) return connected;
    try {
      const candidates = typeof document.querySelectorAll === 'function'
        ? document.querySelectorAll('audio,video')
        : [];
      let fallback = null;
      for (const candidate of candidates) {
        if (!(candidate instanceof HTMLMediaElement)) continue;
        if (!fallback) fallback = candidate;
        if (mediaVisible(candidate)) return candidate;
      }
      if (fallback) return fallback;
      const media = document.querySelector('audio,video');
      return media instanceof HTMLMediaElement ? media : null;
    } catch {
      return null;
    }
  }

  function currentMediaForPlayerActions() {
    const known = mediaLookup.media;
    if (known && known.isConnected) return known;
    if (known) mediaLookup.media = null;
    const now = Date.now();
    if (now - mediaLookup.lastFallbackAt < MEDIA_LOOKUP_THROTTLE_MS) {
      return trackedMediaWithoutLayout();
    }
    mediaLookup.lastFallbackAt = now;
    const media = resolveMediaForPlayerActions();
    if (media) mediaLookup.media = media;
    return media;
  }

  function ensurePlayerActions() {
    if (playerActions || state.retired) return playerActions;
    state.lastActionsSongKey = null;
    const api = globalThis.SlowedReverbPlayerActions;
    if (!api || typeof api.createPlayerActions !== 'function') return null;
    try {
      playerActions = api.createPlayerActions({
        window,
        document,
        mediaProvider: currentMediaForPlayerActions,
        pageHook: {
          setVolume: (percent) => requestPageVolume(percent),
          syncVolumeUi: (percent) => requestVolumeUiSync(percent),
        },
        storage: {
          get: (key) => chrome.storage.local.get(key),
          saveSection: (entry) => chrome.runtime.sendMessage({ type: 'SAVE_PLAYER_SECTION', entry }),
          saveVolume: (percent) => savePlayerVolume(percent),
          getLockPitch: () => state.settings.lockPitch === true,
          saveLockPitch: (value) => saveLockPitch(value),
          subscribe: (callback) => {
            if (!chrome.storage || !chrome.storage.onChanged) return () => {};
            const handler = (changes, area) => {
              if (area !== 'local' || !changes || !changes.playerActions) return;
              const value = changes.playerActions.newValue;
              callback(value && Array.isArray(value.sections) ? value.sections : []);
            };
            chrome.storage.onChanged.addListener(handler);
            return () => {
              try {
                chrome.storage.onChanged.removeListener(handler);
              } catch {
              }
            };
          },
        },
      });
    } catch {
      playerActions = null;
      return null;
    }
    if (state.pageSongPushed) pushSongToActions(state.pageSongId, state.pageSongHref);
    void playerActions.start();
    return playerActions;
  }

  function stopPlayerActions() {
    const current = playerActions;
    playerActions = null;
    state.lastActionsSongKey = null;
    for (const pending of pendingVolumeRequests.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ volume: null, applied: false, source: 'none' });
    }
    pendingVolumeRequests.clear();
    if (!current) return;
    try {
      current.stop();
    } catch {
    }
  }

  function syncPlayerActions() {
    if (state.retired || !state.eligible || state.bypass) {
      stopPlayerActions();
      return;
    }
    const current = ensurePlayerActions();
    if (current) current.sync();
  }
  const ATTACH_RETRY_MAX_ATTEMPTS = 20;
  const ATTACH_RETRY_MAX_DELAY_MS = 2000;
  const ATTACH_STABILITY_MS = 5000;
  const MUTE_CORRECTION_WINDOW_MS = 1000;
  const MUTE_CORRECTION_BUDGET = 8;
  const MUTE_COOLDOWN_MS = 1000;
  const RATE_CORRECTION_MS = 50;

  function startRateWatchdog() {
    stopRateWatchdog();
    rateWatchdogTimer = setInterval(() => {
      if (!state.eligible || state.bypass) return;
        let anyPlaying = false;
      for (const controller of state.media.values()) {
        const element = controller.media;
        if (element && !element.paused && !element.ended) {
          anyPlaying = true;
          break;
        }
      }
      if (!anyPlaying) return;
      if (state.context && state.context.state !== 'running') {
        void resumeContext();
      }
      if (!state.workletLoaded && state.context && state.context.state === 'running') {
        const now = Date.now();
        if (state.workletRetryCount < 3 && now - state.workletLastRetry >= 5000) {
          state.workletRetryCount += 1;
          state.workletLastRetry = now;
          const workletContext = state.context;
          const url = workletUrl();
          if (!url) {
            state.lastError = 'Worklet: extension context invalidated.';
            state.workletRetryCount = 3;
            return;
          }
          void workletContext.audioWorklet.addModule(url).then(() => {
            state.workletLoaded = true;
            state.workletRetryCount = 0;
            state.lastError = '';
            syncAllMedia();
          }).catch((workletError) => {
            debugRecord('cs', 'error', 'worklet_failed');
            state.lastError = 'Worklet: ' + (workletError && workletError.message ? workletError.message : workletError);
          });
        }
      }
      for (const controller of state.media.values()) {
        if ((!controller.attached && !controller.fallback) || controller.failed) continue;
        enforceElementMute(controller);
        if (Math.abs(controller.media.playbackRate - state.settings.slow) > 0.02) {
          setMediaPlaybackState(controller, state.settings.slow, state.settings.lockPitch);
        }
      }
    }, 2000);
  }

  function stopRateWatchdog() {
    if (rateWatchdogTimer !== null) {
      clearInterval(rateWatchdogTimer);
      rateWatchdogTimer = null;
    }
  }

  function queueRecovery(reason) {
    if (state.retired || recoveryTimer) return;

    if (!state.pageHookReady || reason === 'bootstrap' || reason === 'missing-hook') {
      void requestHookRefresh(reason);
    }

    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      void refreshRuntimeState().then(() => {
        queueScan();
        syncAllMedia();
      });
    }, 50);
  }

  function queueCriticalRecovery(reason) {
    if (!state.pageHookReady || reason === 'bootstrap' || reason === 'missing-hook') {
      void requestHookRefresh(reason);
    }

    queueMicrotask(() => {
      queueScan();
      syncAllMedia();
    });
  }

  async function requestHookRefresh(reason) {
    if (state.retired || state.hookRefreshQueued) return;
    state.hookRefreshQueued = true;
    const token = mintPageHookToken();

    try {
      const result = await chrome.runtime.sendMessage({
        type: 'ENSURE_TAB_HOOKS',
        reason: String(reason || 'recovery'),
        token,
      });
      if (result && result.ok !== false) {
        state.pageHookReady = true;
      }
    } catch {
    } finally {
      state.hookRefreshQueued = false;
    }
  }

  async function refreshRuntimeState() {
    if (state.retired) return;
    try {
      const runtime = await requestRuntimeState();
      if (runtime && typeof runtime === 'object') {
        try {
          applyRuntimeState(runtime);
        } catch {
        }
      }
    } catch {
    }
  }

  function scanMediaElements() {
    for (const [media, controller] of state.media.entries()) {
      if (media.isConnected) continue;
      if (mediaLookup.media === media) mediaLookup.media = null;
      teardownController(controller, true, state.context);
      state.media.delete(media);
    }

    document.querySelectorAll('audio,video').forEach((media) => {
      if (media instanceof HTMLMediaElement) {
        trackMedia(media);
      }
    });
  }

  function trackMedia(media) {
    if (state.media.has(media)) return state.media.get(media);

    const controller = {
      media,
      attached: false,
      attachedSrc: '',
      sourceStale: false,
      failed: false,
      fallback: false,
      fallbackTerminal: false,
      processorFailures: 0,
      attachedAt: 0,
      generation: 0,
      pendingRetry: null,
      attachAttempts: 0,
      attachBudgetExhausted: false,
      teardownPending: false,
      teardownTimer: null,
      lastAttachReset: 0,
      attachError: '',
      stream: null,
      source: null,
      dryGain: null,
      reverbCompGain: null,
      masterGain: null,
      limiter: null,
      dattorroNode: null,
      originalRate: media.playbackRate,
      originalPitch: readPitchState(media),
      originalMuted: media.muted,
      internalRateWrite: false,
      internalMuteWrite: false,
      muteCorrections: [],
      mutePausedUntil: 0,
      budgetBypassed: false,
      budgetBypassedUntil: 0,
      lastPostedParams: null,
      rateHandler: null,
      resetHandler: null,
      loadHandler: null,
      loadedDataHandler: null,
      volumeHandler: null,
      rateTimer: null,
      ratePending: false,
      lastRateCorrectionAt: 0,
      attachCount: 0,
      trackWatchers: [],
      trackMuted: false,
      fallbackReason: '',
      captureProbeCount: 0,
      captureProbeSource: '',
    };

    function applyRateCorrection() {
      controller.ratePending = false;
      controller.lastRateCorrectionAt = Date.now();
      if (controller.teardownPending) return;
      if (shouldBeActiveForController(controller)) {
        const intended = intendedPlaybackState(controller, state.settings.slow, state.settings.lockPitch);
        const rateDiffers = media.playbackRate !== intended.intendedRate || media.defaultPlaybackRate !== intended.intendedRate || !pitchStateMatches(media, intended.intendedPitch);
        if (!rateDiffers && media.muted === isAudible(controller)) return;
        const coverParam = rateDiffers && !controller.sourceStale && controller.masterGain ? controller.masterGain.gain : null;
        if (coverParam) {
          const now = state.context ? state.context.currentTime : 0;
          try {
            coverParam.cancelScheduledValues(now);
          } catch {
          }
          coverParam.setValueAtTime(coverParam.value, now);
          if (typeof coverParam.linearRampToValueAtTime === 'function') {
            coverParam.linearRampToValueAtTime(0, now + 0.005);
          }
        }
        writeIntendedRate(controller, state.settings.slow, state.settings.lockPitch);
        enforceElementMute(controller);
        if (coverParam && !controller.budgetBypassed) {
          rampGain(controller.masterGain.gain, media.volume);
        }
      } else {
        controller.originalRate = media.playbackRate;
        controller.originalPitch = readPitchState(media);
      }
    }

    controller.rateHandler = () => {
      if (controller.internalRateWrite) return;
      controller.ratePending = true;
      if (controller.rateTimer !== null) return;
      const elapsed = Date.now() - controller.lastRateCorrectionAt;
      if (elapsed >= RATE_CORRECTION_MS) {
        applyRateCorrection();
        return;
      }
      controller.rateTimer = setTimeout(() => {
        controller.rateTimer = null;
        if (controller.ratePending) applyRateCorrection();
      }, RATE_CORRECTION_MS - elapsed);
    };

    controller.resetHandler = () => {
      resetMuteDampener(controller);
      markTapStale(controller);
      queueCriticalRecovery('emptied');
    };

    controller.loadHandler = () => {
      markTapStale(controller);
      queueCriticalRecovery('loadedmetadata');
    };

    controller.loadedDataHandler = () => {
      if (!controller.attached || controller.failed) return;
      writeIntendedRate(controller, state.settings.slow, state.settings.lockPitch);
    };

    controller.volumeHandler = () => {
      if (controller.attached && controller.masterGain && !controller.teardownPending) {
        if (controller.sourceStale || controller.budgetBypassed) {
          rampToZero(controller.masterGain.gain);
        } else {
          rampGain(controller.masterGain.gain, controller.media.volume);
        }
      }
      enforceElementMute(controller);
    };

    media.addEventListener('ratechange', controller.rateHandler);
    media.addEventListener('emptied', controller.resetHandler);
    media.addEventListener('loadedmetadata', controller.loadHandler);
    media.addEventListener('loadeddata', controller.loadedDataHandler);
    media.addEventListener('volumechange', controller.volumeHandler);
    state.media.set(media, controller);
    return controller;
  }

  function markTapStale(controller) {
    resetAttachBudget(controller);
    clearTrackWatchers(controller);
    if (controller.trackMuted) {
      controller.trackMuted = false;
      stopTracks(controller.stream);
      controller.stream = null;
    }
    if (controller.teardownPending) return;
    if (!controller.attached) {
      resetMuteDampener(controller);
      return;
    }
    resetMuteDampener(controller);
    if (controller.masterGain) rampToZero(controller.masterGain.gain);
    bumpGeneration(controller);
    controller.sourceStale = true;
    controller.internalMuteWrite = true;
    setMuted(controller, true);
    queueMicrotask(() => {
      controller.internalMuteWrite = false;
    });
  }

  function shouldBeActiveForController(controller) {
    return state.eligible && !state.bypass && !settingsAreNeutral() && controller && (controller.attached || controller.fallback) && !controller.failed;
  }

  function syncAllMedia(retryCount = 0, origin) {
    if (state.retired) return;
    for (const controller of state.media.values()) {
      syncMediaController(controller, retryCount, origin);
    }
    const needsGraph = state.eligible && !state.bypass && !settingsAreNeutral();
    if (needsGraph && rateWatchdogTimer === null) {
      startRateWatchdog();
    } else if (!needsGraph && rateWatchdogTimer !== null) {
      stopRateWatchdog();
    }
    if (!needsGraph && state.safetyPollTimer !== null) {
      clearSafetyPoll();
    } else if (needsGraph && state.safetyPollTimer === null) {
      ensureSafetyPoll();
    }
    syncPlayerActions();
    maybeSuspendContext();
  }

  function syncMediaController(controller, retryCount = 0, origin) {
    if (state.retired || !controller || !controller.media.isConnected) return;

    if (!state.eligible || state.bypass || settingsAreNeutral()) {
      applyBypassState(controller);
      return;
    }

    if (!mediaVisible(controller.media)) {
      let hasVisible = false;
      for (const [media] of state.media.entries()) {
        if (media !== controller.media && media.isConnected && mediaVisible(media)) {
          hasVisible = true;
          break;
        }
      }
      if (hasVisible) {
        applyBypassState(controller);
        return;
      }
    }

    if (controller.budgetBypassed) {
      if (Date.now() < controller.budgetBypassedUntil) {
        enforceElementMute(controller);
        return;
      }
      controller.budgetBypassed = false;
      controller.budgetBypassedUntil = 0;
    }

    if (isProtectedMedia(controller.media) || captureBlockReason(controller.media)) {
      cancelAttachRetry(controller);
      enterFallback(controller, true, false, 'blocked');
      return;
    }

    let terminalRecovered = false;
    if (controller.fallback && controller.fallbackTerminal) {
      if (origin !== 'safety' || controller.fallbackReason !== 'blocked') {
        const cleanSlow = parseFloat(state.settings.slow.toFixed(2));
        setMediaPlaybackState(controller, cleanSlow, state.settings.lockPitch);
        return;
      }
      controller.fallbackTerminal = false;
      controller.attachAttempts = 0;
      controller.attachBudgetExhausted = false;
      terminalRecovered = true;
    }
    if (controller.fallback && origin === 'safety' && !terminalRecovered) {
      const cleanSlow = parseFloat(state.settings.slow.toFixed(2));
      setMediaPlaybackState(controller, cleanSlow, state.settings.lockPitch);
      return;
    }
    if (controller.trackMuted) {
      const cleanSlow = parseFloat(state.settings.slow.toFixed(2));
      setMediaPlaybackState(controller, cleanSlow, state.settings.lockPitch);
      return;
    }

    if (controller.attachBudgetExhausted) return;

    void resumeContext();
    if (!ensureAttached(controller)) {
      if (controller.attached) {
        if (controller.sourceStale) {
          writeIntendedRate(controller, state.settings.slow, state.settings.lockPitch);
        }
        scheduleAttachRetry(controller, retryCount);
        return;
      }
      if (state.context && state.context.state === 'running') {
        scheduleAttachRetry(controller, retryCount);
        return;
      }
      if (!state.context) {
        scheduleAttachRetry(controller, retryCount);
        return;
      }
      const resumeGeneration = controller.generation;
      void resumeContext().then(() => {
        if (state.retired || resumeGeneration !== controller.generation) return;
        if (!controller.media.isConnected) return;
        if (!state.eligible || state.bypass) return;
        if (!state.context || state.context.state !== 'running') return;
        syncMediaController(controller, retryCount);
      });
      return;
    }
    cancelAttachRetry(controller);
    resetBudgetOnSustainedSuccess(controller);

    updateWetChain(controller);
    const cleanSlow = parseFloat(state.settings.slow.toFixed(2));
    setMediaPlaybackState(controller, cleanSlow, state.settings.lockPitch);
  }

  function resetAttachBudget(controller, force = false, reason = '') {
    if (!controller) return;
    const probeSource = String((controller.media && (controller.media.currentSrc || controller.media.src)) || '');
    const sameSource = controller.captureProbeSource === probeSource;
    if (!force && reason === 'play' && sameSource && controller.captureProbeCount > 0
      && !controller.attachBudgetExhausted && !controller.sourceStale && controller.fallback) return false;
    controller.captureProbeCount = 0;
    controller.captureProbeSource = probeSource;
    controller.attachAttempts = 0;
    controller.processorFailures = 0;
    controller.lastAttachReset = Date.now();
    controller.attachBudgetExhausted = false;
    controller.fallbackTerminal = false;
    if (controller.fallback) exitFallback(controller);
    return true;
  }

  function resetBudgetOnSustainedSuccess(controller) {
    if (!controller || !controller.attached || !controller.attachedAt) return;
    if (Date.now() - controller.attachedAt < ATTACH_STABILITY_MS) return;
    controller.processorFailures = 0;
    controller.attachAttempts = 0;
    controller.attachBudgetExhausted = false;
  }

  function resetAllAttachBudgets() {
    for (const controller of state.media.values()) resetAttachBudget(controller);
  }

  function scheduleAttachRetry(controller, retryCount = 0) {
    if (!controller || controller.pendingRetry || controller.attachBudgetExhausted) return;
    const attempt = controller.attachAttempts || 0;
    if (attempt >= ATTACH_RETRY_MAX_ATTEMPTS) {
      controller.attachBudgetExhausted = true;
      if (!controller.attached) {
        if (controller.fallback) return;
        teardownController(controller, false, state.context, 'attach-retry');
      }
      return;
    }
    const delay = Math.min(200 * (attempt + 1), ATTACH_RETRY_MAX_DELAY_MS);
    controller.attachAttempts = attempt + 1;
    controller.lastAttachReset = Date.now();
    const retryGeneration = controller.generation;
    controller.pendingRetry = setTimeout(() => {
      controller.pendingRetry = null;
      if (retryGeneration !== controller.generation) return;
      if (!controller.media.isConnected) return;
      if (!state.eligible || state.bypass) return;
      syncMediaController(controller, attempt + 1);
    }, delay);
  }

  function cancelAttachRetry(controller) {
    if (controller && controller.pendingRetry) {
      clearTimeout(controller.pendingRetry);
      controller.pendingRetry = null;
    }
  }

  function cancelPendingTeardown(controller) {
    if (!controller || controller.teardownPending !== true) return;
    clearTeardownTimer(controller);
    controller.teardownPending = false;
    if (controller.masterGain && !controller.sourceStale) {
      rampGain(controller.masterGain.gain, controller.media.volume);
    }
  }

  function applyBypassState(controller) {
    if (controller && controller.teardownPending) return;
    teardownController(controller, false, state.context, 'bypass');
  }

  function ensureSingleTap(controller) {
    if (!controller.attached) return false;
    if (controller.sourceStale) {
      if (controller.tapInFlight) return false;
      if (!controller.media.currentSrc || !isMediaReadyForAttach(controller.media)) {
        return false;
      }
      return rebuildStreamSource(controller);
    }

    const currentSrc = controller.media.currentSrc;
    if (currentSrc && currentSrc !== controller.attachedSrc) {
      controller.attachedSrc = currentSrc;
    }
    return true;
  }

  function ensureAttached(controller) {
    const attachWasStale = controller.sourceStale;
    cancelPendingTeardown(controller);
    if (controller.attached) return ensureSingleTap(controller);
    if (!isMediaReadyForAttach(controller.media)) return false;

    if (state.context && state.context.state === 'closed') {
      state.context = null;
      state.workletLoaded = false;
    }

    const context = getAudioContext();
    if (!state.workletLoaded || context.state !== 'running') return false;

    controller.failed = false;
    controller.attachError = '';

    let stream = null;
    let source = null;
    try {
      const probeSource = String(controller.media.currentSrc || controller.media.src || '');
      controller.captureProbeCount = probeSource === controller.captureProbeSource
        ? controller.captureProbeCount + 1 : 1;
      controller.captureProbeSource = probeSource;
      stream = captureMediaStream(controller.media);
      if (!stream) {
        throw new Error('captureStream unavailable for this media element.');
      }

      const audioTracks = stream.getAudioTracks();
      if (audioTracks.some((track) => track && track.muted === true)) {
        controller.trackMuted = true;
        watchTrackState(controller, stream);
        enterFallback(controller, false, true);
        return false;
      }
      if (!stream.getAudioTracks().length) {
        stream.addEventListener('addtrack', function onTrack(event) {
          if (event.track.kind === 'audio') {
            stream.removeEventListener('addtrack', onTrack);
            queueScan();
          }
        });

        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
        if (controller.masterGain) {
          rampToZero(controller.masterGain.gain);
        }
        controller.sourceStale = true;
        bumpGeneration(controller);
        enterFallback(controller);
        return false;
      }

      watchTrackState(controller, stream);
      source = context.createMediaStreamSource(stream);
      const dryGain = context.createGain();
      const reverbCompGain = context.createGain();
      const masterGain = context.createGain();
      const dattorroNode = new AudioWorkletNode(context, 'dattorro-reverb');
      watchProcessorErrors(controller, dattorroNode);

      const initial = computeMixLevels(state.settings.reverbIntensity);
      const initialParams = initial.params;
      dattorroNode.port.postMessage({ type: 'reset' });
      dattorroNode.port.postMessage({ type: 'setParams', params: initialParams });

      dryGain.gain.value = 0;
      reverbCompGain.gain.value = unityLevels(initial).comp;
      masterGain.gain.value = 0;

      source.connect(dryGain);
      source.connect(dattorroNode);
      dattorroNode.connect(reverbCompGain);
      let limiter = null;
      try {
        if (typeof context.createDynamicsCompressor === 'function') {
          limiter = context.createDynamicsCompressor();
          limiter.threshold.value = -1.5;
          limiter.knee.value = 0;
          limiter.ratio.value = 20;
          limiter.attack.value = 0.001;
          limiter.release.value = 0.25;
        }
      } catch {
        limiter = null;
      }
      if (limiter) {
        dryGain.connect(limiter);
        reverbCompGain.connect(limiter);
        limiter.connect(masterGain);
      } else {
        dryGain.connect(masterGain);
        reverbCompGain.connect(masterGain);
      }
      masterGain.connect(context.destination);

      controller.media.muted = true;

      controller.stream = stream;
      controller.source = source;
      controller.dryGain = dryGain;
      controller.reverbCompGain = reverbCompGain;
      controller.masterGain = masterGain;
      controller.limiter = limiter;
      controller.dattorroNode = dattorroNode;
      controller.attached = true;
      controller.attachedAt = Date.now();
      controller.attachedSrc = controller.media.currentSrc;
      const attachEvent = controller.attachCount > 0 ? 'reattach' : 'attach';
      const attachReason = Date.now() - state.lastNavigationAt < 1000
        ? 'navigation'
        : (attachWasStale ? 'element-swap' : 'initial');
      debugRecord('cs', attachEvent, attachReason);
      controller.attachCount += 1;
      alignBeforeAudible(controller);
      resetMuteDampener(controller);
      controller.lastPostedParams = JSON.stringify(initialParams);
      controller.attachError = '';
      const attachGeneration = controller.generation;
      void resumeContext().then(() => {
        if (attachGeneration !== controller.generation) return;
        syncMediaController(controller, 0);
      });
      return true;
    } catch (error) {
      if (source) {
        disconnectNode(source);
      }
      if (stream) {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
      }
      debugRecord('cs', 'error', 'attach_failed');
      controller.failed = true;
      controller.attachError = 'Could not attach audio effect.';
      state.lastError = String(error && error.message ? error.message : error);
      enterFallback(controller);
      return false;
    }
  }

  function rebuildStreamSource(controller) {
    controller.tapInFlight = true;
    let capturedStream = null;
    try {
      if (controller.masterGain) rampGain(controller.masterGain.gain, 0, 0.005);
      controller.internalMuteWrite = true;
      controller.media.muted = true;
      queueMicrotask(() => {
        controller.internalMuteWrite = false;
      });

      const probeSource = String(controller.media.currentSrc || controller.media.src || '');
      controller.captureProbeCount = probeSource === controller.captureProbeSource
        ? controller.captureProbeCount + 1 : 1;
      controller.captureProbeSource = probeSource;
      const stream = captureMediaStream(controller.media);
      if (!stream) {
        throw new Error('captureStream unavailable for this media element.');
      }
      capturedStream = stream;

      const rebuildTracks = stream.getAudioTracks();
      if (rebuildTracks.some((track) => track && track.muted === true)) {
        controller.trackMuted = true;
        watchTrackState(controller, stream);
        stopTracks(controller.stream);
        controller.stream = stream;
        enterFallback(controller, false, true);
        return false;
      }
      if (!rebuildTracks.length) {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
        controller.sourceStale = true;
        enterFallback(controller);
        return false;
      }

      const source = state.context.createMediaStreamSource(stream);
      source.connect(controller.dryGain);
      source.connect(controller.dattorroNode);

      if (controller.dattorroNode) {
        controller.dattorroNode.port.postMessage({ type: 'reset' });
        const { params } = computeMixLevels(state.settings.reverbIntensity);
        controller.dattorroNode.port.postMessage({ type: 'setParams', params });
        controller.lastPostedParams = JSON.stringify(params);
      }

      const previousSource = controller.source;
      const previousStream = controller.stream;

      watchTrackState(controller, stream);
      controller.source = source;
      controller.stream = stream;
      controller.attachedSrc = controller.media.currentSrc;
      controller.failed = false;
      controller.attachError = '';

      void resumeContext();

      disconnectNode(previousSource);
      if (previousStream) {
        previousStream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
      }

      resetMuteDampener(controller);
      alignBeforeAudible(controller);
      return true;
    } catch (error) {
      disconnectNode(controller.source);
      if (controller.stream) {
        controller.stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
      }
      controller.stream = null;
      controller.source = null;
      controller.sourceStale = true;
      bumpGeneration(controller);
      if (capturedStream) {
        capturedStream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
      }
      debugRecord('cs', 'error', 'attach_failed');
      controller.failed = true;
      controller.attachError = 'Could not attach audio effect.';
      state.lastError = String(error && error.message ? error.message : error);
      enterFallback(controller);
      return false;
    } finally {
      controller.tapInFlight = false;
    }
  }

  function getAudioContext() {
    if (!state.context) {
      state.context = new AudioContext();
      state.context.onstatechange = handleContextStateChange;
      void loadWorklet(state.context);
    }
    return state.context;
  }

  function handleContextStateChange() {
    const context = state.context;
    if (!context || state.retired) return;
    if (context.state === 'running') {
      syncAllMedia();
      return;
    }
    if (context.state === 'closed') {
      for (const controller of [...state.media.values()]) {
        if (controller.attached) teardownController(controller, false, null, 'context-closed');
      }
      state.context = null;
      state.workletLoaded = false;
      state.workletRetryCount = 0;
      syncAllMedia();
      return;
    }
    for (const controller of state.media.values()) {
      if (controller.media && !controller.media.paused && !controller.media.ended) {
        void resumeContext();
        return;
      }
    }
  }

  async function resumeContext() {
    if (!state.context || state.context.state === 'running') return;
    try {
      await state.context.resume();
    } catch {
    }
  }

  function captureMediaStream(media) {
    if (typeof media.captureStream === 'function') {
      return media.captureStream();
    }

    return null;
  }

  function isMediaReadyForAttach(media) {
    try {
      if (media && (media.mediaKeys || (typeof media.encrypted === 'function' && media.encrypted()))) return false;
    } catch {
      return false;
    }
    return Boolean(
      media &&
      !media.paused &&
      !media.ended &&
      media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      (media.currentSrc || media.srcObject)
    );
  }

  async function loadWorklet(context) {
    try {
      const url = workletUrl();
      if (!url) {
        state.lastError = 'Worklet: extension context invalidated.';
        return;
      }
      await context.audioWorklet.addModule(url);
      state.workletLoaded = true;
      state.workletRetryCount = 0;
      syncAllMedia();
    } catch (e) {
      debugRecord('cs', 'error', 'worklet_failed');
      state.lastError = 'Worklet: ' + (e.message || e);
      if (!state.workletLoaded && context.state === 'running') {
        try {
          const url = workletUrl();
          if (!url) return;
          await context.audioWorklet.addModule(url);
          state.workletLoaded = true;
          state.workletRetryCount = 0;
          state.lastError = '';
          syncAllMedia();
        } catch (retryError) {
          state.lastError = 'Worklet: ' + (retryError.message || retryError);
          state.workletLastRetry = Date.now();
        }
      }
    }
  }

  function computeDattorroParams(intensity) {
    const numeric = Number(intensity);
    const i = Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : 0;
    if (i <= 0) {
      return { wetGain: 0, decay: 0, damping: 1, preDelay: 0 };
    }
    // Scale the wet send instead of clipping it: a clipped curve went flat
    // above ~50% and left half the slider dead. Scaling reaches the same
    // bounded 0.6 maximum with a distinct value at every step, and the
    // equal-power dry complement stays strong.
    const wetCap = 0.6;
    return {
      preDelay: 0.44 + i * 0.1,
      preFilter: 0.7 + i * 0.1,
      inputDiff1: 0.75,
      inputDiff2: 0.625,
      decayDiff1: 0.65 + i * 0.05,
      decay: Math.pow(i, 0.75) * 0.58,
      damping: Math.min(0.5 + Math.pow(i, 0.6) * 0.4, 0.78),
      wetGain: wetCap * Math.pow(i, 0.75),
    };
  }

  function computePostParams(intensity) {
    const base = computeDattorroParams(intensity > 0 ? intensity : (state.lastNonzeroIntensity || 0.5));
    return { ...base, wetGain: intensity > 0 ? base.wetGain : 0 };
  }

  const WET_TRANSFER_BY_INTENSITY = [0.5814, 0.6193, 0.6698, 0.7384];

  const MIX_HEADROOM = 0.9;

  function wetTransferForIntensity(intensity) {
    const numeric = Number(intensity);
    const i = Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : 0;
    const span = WET_TRANSFER_BY_INTENSITY.length - 1;
    const index = i * span;
    const lo = Math.min(span, Math.floor(index));
    const hi = Math.min(span, lo + 1);
    const k = WET_TRANSFER_BY_INTENSITY[lo] + (WET_TRANSFER_BY_INTENSITY[hi] - WET_TRANSFER_BY_INTENSITY[lo]) * (index - lo);
    return Math.max(1e-6, k);
  }

  function computeMixLevels(intensity) {
    const params = computePostParams(intensity);
    const wet = params.wetGain;
    return {
      params,
      dry: MIX_HEADROOM * Math.sqrt(Math.max(0, 1 - wet * wet)),
      comp: MIX_HEADROOM / wetTransferForIntensity(intensity),
    };
  }

  function rampGain(param, value, tau = 0.015) {
    if (!param || !state.context) return;
    const target = Math.round(Number(value) * 1000) / 1000;
    debugRecord('cs', 'gain.ramp', target + '/' + Math.round(tau * 1000) + 'ms');
    param.setTargetAtTime(value, state.context.currentTime, tau);
  }

  function rampToZero(param) {
    if (!param || !state.context) return;
    debugRecord('cs', 'gain.ramp', '0/' + Math.round(MASTER_RAMP_SECONDS * 1000) + 'ms');
    const now = state.context.currentTime;
    try {
      param.cancelAndHoldAtTime(now);
    } catch {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
    }
    if (typeof param.linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(0, now + MASTER_RAMP_SECONDS);
    } else {
      param.setValueAtTime(0, now);
    }
  }

  function updateWetChain(controller) {
    if (!controller.dattorroNode) return;
    const levels = computeMixLevels(state.settings.reverbIntensity);
    const { params } = levels;
    const signature = JSON.stringify(params);
    if (signature === controller.lastPostedParams) return;
    controller.lastPostedParams = signature;
    controller.dattorroNode.port.postMessage({ type: 'setParams', params });
    applyMixLevels(controller, levels);
  }

  function unityLevels(measured) {
    const wet = measured.params.wetGain;
    const total = measured.dry + measured.comp * wet;
    const trim = total > 0 ? 1 / total : 1;
    return {
      params: measured.params,
      dry: measured.dry * trim,
      comp: measured.comp * trim,
    };
  }

  function applyMixLevels(controller, measured) {
    const levels = unityLevels(measured);
    if (controller.dryGain) rampGain(controller.dryGain.gain, levels.dry);
    if (controller.reverbCompGain) rampGain(controller.reverbCompGain.gain, levels.comp);
  }

  function pitchStateMatches(media, intended) {
    const keys = ['preservesPitch', 'mozPreservesPitch', 'webkitPreservesPitch'];
    for (const key of keys) {
      if (!(key in media) || typeof intended[key] === 'undefined') continue;
      if (media[key] !== intended[key]) return false;
    }
    return true;
  }

  function resetMuteDampener(controller) {
    if (!controller) return;
    controller.muteCorrections.length = 0;
    controller.mutePausedUntil = 0;
    controller.budgetBypassed = false;
    controller.budgetBypassedUntil = 0;
  }

  function claimMuteCorrection(controller) {
    const now = Date.now();
    if (now < controller.mutePausedUntil) return false;
    controller.mutePausedUntil = 0;
    const cutoff = now - MUTE_CORRECTION_WINDOW_MS;
    const corrections = controller.muteCorrections;
    while (corrections.length > 0 && corrections[0] <= cutoff) {
      corrections.shift();
    }
    if (corrections.length >= MUTE_CORRECTION_BUDGET) {
      controller.mutePausedUntil = now + MUTE_COOLDOWN_MS;
      return false;
    }
    corrections.push(now);
    return true;
  }

  function settleAttachedVolume() {
    for (const controller of state.media.values()) {
      if (!controller.attached || !controller.media || controller.teardownPending) continue;
      const media = controller.media;
      if (media.muted === false) {
        controller.internalMuteWrite = true;
        setMuted(controller, true);
        queueMicrotask(() => {
          controller.internalMuteWrite = false;
        });
        controller.budgetBypassed = false;
        controller.budgetBypassedUntil = 0;
      }
      if (controller.masterGain && !controller.sourceStale) {
        rampGain(controller.masterGain.gain, media.volume);
      }
    }
  }

  function enforceElementMute(controller) {
    if (!state.eligible || state.bypass || settingsAreNeutral()) return;
    if (!isAudible(controller) || controller.teardownPending) return;
    const media = controller.media;
    if (!media || media.muted === true) return;
    if (controller.internalMuteWrite) return;
    if (!claimMuteCorrection(controller)) {
      const pausedUntil = controller.mutePausedUntil;
      controller.budgetBypassed = true;
      controller.budgetBypassedUntil = pausedUntil;
      if (controller.masterGain) rampToZero(controller.masterGain.gain);
      return;
    }

    if (controller.budgetBypassed) {
      controller.budgetBypassed = false;
      controller.budgetBypassedUntil = 0;
    }
    controller.internalMuteWrite = true;

    setMuted(controller, true);
    try {
      if (controller.masterGain && !controller.sourceStale) {
        rampGain(controller.masterGain.gain, media.volume);
      }
    } finally {
      queueMicrotask(() => {
        controller.internalMuteWrite = false;
      });
    }
  }

  function intendedPlaybackState(controller, rate, lockPitch = false) {
    const neutral = Math.abs(rate - 1) < 0.001;
    const preserved = lockPitch === true;
    return {
      neutral,
      intendedRate: neutral ? controller.originalRate : parseFloat(rate.toFixed(2)),
      intendedPitch: neutral
        ? controller.originalPitch
        : { preservesPitch: preserved, mozPreservesPitch: preserved, webkitPreservesPitch: preserved },
    };
  }

  function writeIntendedRate(controller, rate, lockPitch = false) {
    const media = controller.media;
    const { neutral, intendedRate, intendedPitch } = intendedPlaybackState(controller, rate, lockPitch);
    if (media.playbackRate === intendedRate && media.defaultPlaybackRate === intendedRate && pitchStateMatches(media, intendedPitch)) return true;

    const fromRate = media.playbackRate;
    controller.internalRateWrite = true;

    try {
      if (neutral) {
        applyPitchState(media, controller.originalPitch);
        media.playbackRate = controller.originalRate;
        media.defaultPlaybackRate = controller.originalRate;
      } else {
        setPreservesPitch(media, lockPitch === true);
        media.playbackRate = parseFloat(rate.toFixed(2));
        media.defaultPlaybackRate = parseFloat(rate.toFixed(2));
      }
    } finally {
      queueMicrotask(() => {
        controller.internalRateWrite = false;
      });
    }
    if (typeof debugRecord === 'function' && media.playbackRate !== fromRate) {
      debugRecord('cs', 'rate.change', fromRate + '->' + media.playbackRate);
    }
    return media.playbackRate === intendedRate && media.defaultPlaybackRate === intendedRate && pitchStateMatches(media, intendedPitch);
  }

  function alignBeforeAudible(controller) {
    if (!controller.attached) return false;
    exitFallback(controller);

    if (!writeIntendedRate(controller, state.settings.slow, state.settings.lockPitch)) {
      if (controller.masterGain) rampToZero(controller.masterGain.gain);
      controller.sourceStale = true;
      return false;
    }

    controller.sourceStale = false;
    applyMixLevels(controller, computeMixLevels(state.settings.reverbIntensity));
    if (controller.masterGain) {
      rampGain(controller.masterGain.gain, controller.media.volume);
    }
    return true;
  }

  function setMediaPlaybackState(controller, rate, lockPitch = false) {
    const media = controller.media;
    const { intendedRate, intendedPitch } = intendedPlaybackState(controller, rate, lockPitch);
    const intendedMuted = isAudible(controller);

    if (media.playbackRate === intendedRate && media.defaultPlaybackRate === intendedRate && media.muted === intendedMuted && pitchStateMatches(media, intendedPitch)) {
      return;
    }

    writeIntendedRate(controller, rate, lockPitch);

    if (intendedMuted) {
      enforceElementMute(controller);
    } else {
      setMuted(controller, false);
    }
  }

  function reassertPlaybackRates() {
    if (state.retired || !state.eligible || state.bypass) return;
    for (const controller of state.media.values()) {
      if ((!controller.attached && !controller.fallback) || controller.failed) continue;
      writeIntendedRate(controller, state.settings.slow, state.settings.lockPitch);
    }
  }

  const PROCESSOR_REATTACH_MAX = 1;

  function watchProcessorErrors(controller, node) {
    const fail = () => handleProcessorFailure(controller, node);
    node.onprocessorerror = fail;
    if (typeof node.addEventListener === 'function') {
      node.addEventListener('error', fail);
    }
  }

  function handleProcessorFailure(controller, node) {
    if (state.retired || !controller || !node || controller.dattorroNode !== node) return;
    if (controller.attachedAt && Date.now() - controller.attachedAt >= ATTACH_STABILITY_MS) {
      controller.processorFailures = 0;
      controller.attachAttempts = 0;
      controller.attachBudgetExhausted = false;
    }
    controller.processorFailures = (controller.processorFailures || 0) + 1;
    const wasTeardownPending = controller.teardownPending === true;
    if (wasTeardownPending) {
      clearTeardownTimer(controller);
      controller.teardownPending = false;
    }
    cancelAttachRetry(controller);
    bumpGeneration(controller);
    if (controller.masterGain) rampToZero(controller.masterGain.gain);
    disconnectNode(controller.source);
    disconnectNode(controller.dryGain);
    disconnectNode(controller.reverbCompGain);
    disconnectNode(controller.masterGain);
    disconnectNode(controller.limiter);
    disconnectNode(node);
    if (controller.stream) {
      controller.stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
        }
      });
    }
    if (controller.media) setMuted(controller, false);
    debugRecord('cs', 'error', 'processor_failed');
    controller.attached = false;
    controller.attachedSrc = '';
    controller.sourceStale = false;
    controller.stream = null;
    controller.source = null;
    controller.dryGain = null;
    controller.reverbCompGain = null;
    controller.masterGain = null;
    controller.limiter = null;
    controller.fallback = false;
    controller.fallbackTerminal = false;
    controller.attachedAt = 0;
    controller.dattorroNode = null;
    controller.failed = true;
    controller.attachError = 'Audio processor failed.';
    state.lastError = 'Audio processor failed.';
    if (wasTeardownPending) {
      if (!state.eligible || state.bypass || settingsAreNeutral()) {
        restoreMediaPlaybackState(controller);
      } else if (controller.media && controller.media.isConnected) {
        enterFallback(controller);
      } else {
        restoreMediaPlaybackState(controller);
      }
      return;
    }
    if ((controller.processorFailures || 0) > PROCESSOR_REATTACH_MAX) {
      if (controller.media && controller.media.isConnected && state.eligible && !state.bypass) {
        enterFallback(controller, true);
      }
      return;
    }
    if (!controller.media || !controller.media.isConnected || !state.eligible || state.bypass) return;
    scheduleAttachRetry(controller, 0);
  }

  function clearTeardownTimer(controller) {
    if (!controller || controller.teardownTimer === null || typeof controller.teardownTimer === 'undefined') return;
    clearTimeout(controller.teardownTimer);
    controller.teardownTimer = null;
  }

  function teardownController(controller, removeCompletely, context, reason = 'other') {
    if (!controller) return;
    const deferred = Boolean(controller.attached && !removeCompletely && context && context.state !== 'closed');
    debugRecord('cs', 'teardown', reason + (deferred ? '/deferred' : '/now'));
    if (deferred) debugRecord('cs', 'detach', reason + '/deferred');
    cancelAttachRetry(controller);
    bumpGeneration(controller);

    const finish = () => {
      clearTeardownTimer(controller);
      clearTrackWatchers(controller);
      controller.trackMuted = false;
      disconnectNode(controller.source);
      disconnectNode(controller.dryGain);
      disconnectNode(controller.reverbCompGain);
      disconnectNode(controller.masterGain);
      disconnectNode(controller.limiter);
      if (controller.dattorroNode) {
        try { controller.dattorroNode.disconnect(); } catch {}
      }
      if (controller.stream) {
        controller.stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
          }
        });
      }
      restoreMediaPlaybackState(controller);
      controller.attached = false;
      controller.attachedSrc = '';
      controller.sourceStale = false;
      controller.lastPostedParams = null;
      controller.stream = null;
      controller.source = null;
      controller.dryGain = null;
      controller.reverbCompGain = null;
      controller.masterGain = null;
      controller.limiter = null;
      controller.fallback = false;
      controller.dattorroNode = null;
      controller.teardownPending = false;
    };

    if (deferred) {
      debugRecord('cs', 'teardown.wait', 'ms=' + TEARDOWN_RAMP_WAIT_MS);
      if (controller.masterGain) rampToZero(controller.masterGain.gain);
      controller.teardownPending = true;
      controller.teardownTimer = setTimeout(() => {
        controller.teardownTimer = null;
        if (!controller.teardownPending) return;
        finish();
      }, TEARDOWN_RAMP_WAIT_MS);
    } else {
      finish();
    }

    if (removeCompletely && state.media.size <= 1) {
      clearSafetyPoll();
    }
    try {
      maybeSuspendContext();
    } catch {
    }

    if (removeCompletely) {
      if (controller.rateTimer !== null) {
        clearTimeout(controller.rateTimer);
        controller.rateTimer = null;
      }
      if (controller.rateHandler) {
        controller.media.removeEventListener('ratechange', controller.rateHandler);
        controller.rateHandler = null;
      }
      if (controller.resetHandler) {
        controller.media.removeEventListener('emptied', controller.resetHandler);
        controller.resetHandler = null;
      }
      if (controller.loadHandler) {
        controller.media.removeEventListener('loadedmetadata', controller.loadHandler);
        controller.loadHandler = null;
      }
      if (controller.loadedDataHandler) {
        controller.media.removeEventListener('loadeddata', controller.loadedDataHandler);
        controller.loadedDataHandler = null;
      }
      if (controller.volumeHandler) {
        controller.media.removeEventListener('volumechange', controller.volumeHandler);
        controller.volumeHandler = null;
      }
    }
  }

  function restoreMediaPlaybackState(controller) {
    const media = controller.media;
    if (media && media.isConnected === false) {
      try {
        media.pause();
      } catch {
      }
    }
    resetMuteDampener(controller);
    controller.internalRateWrite = true;
    const fromRate = media.playbackRate;

    try {
      applyPitchState(media, controller.originalPitch);
      media.playbackRate = controller.originalRate;
      media.defaultPlaybackRate = controller.originalRate;
      media.muted = false;
      debugRecord('cs', 'media.unmute', '');
    } catch {
    } finally {
      queueMicrotask(() => {
        controller.internalRateWrite = false;
      });
    }
    if (media.playbackRate !== fromRate) {
      debugRecord('cs', 'rate.change', fromRate + '->' + media.playbackRate);
    }
  }

  function readPitchState(media) {
    return {
      preservesPitch: readMaybe(media, 'preservesPitch'),
      mozPreservesPitch: readMaybe(media, 'mozPreservesPitch'),
      webkitPreservesPitch: readMaybe(media, 'webkitPreservesPitch'),
    };
  }

  function applyPitchState(media, pitchState) {
    writeMaybe(media, 'preservesPitch', pitchState.preservesPitch);
    writeMaybe(media, 'mozPreservesPitch', pitchState.mozPreservesPitch);
    writeMaybe(media, 'webkitPreservesPitch', pitchState.webkitPreservesPitch);
  }

  function setPreservesPitch(media, value) {
    writeMaybe(media, 'preservesPitch', value);
    writeMaybe(media, 'mozPreservesPitch', value);
    writeMaybe(media, 'webkitPreservesPitch', value);
  }

  function readMaybe(target, key) {
    return key in target ? target[key] : undefined;
  }

  function writeMaybe(target, key, value) {
    if (!(key in target) || typeof value === 'undefined') return;
    target[key] = value;
  }

  function disconnectNode(node) {
    if (!node) return;
    try {
      node.disconnect();
    } catch {
    }
  }

  function getLiveStatus() {
    let attachedCount = 0;
    let fallbackCount = 0;
    let failedCount = 0;
    let budgetBypassedCount = 0;
    let liveAttachedCount = 0;

    for (const controller of state.media.values()) {
      if (controller.failed) failedCount += 1;
      if (controller.attached) attachedCount += 1;
      if (controller.fallback) fallbackCount += 1;
      if (controller.budgetBypassed) budgetBypassedCount += 1;
      if (controller.attached && !controller.failed && !controller.sourceStale) liveAttachedCount += 1;
    }

    const totalCount = state.media.size;
    const contextRunning = Boolean(state.context && state.context.state === 'running');
    const active = state.eligible && !state.bypass;
    let text = 'Waiting for media.';
    if (!state.eligible) {
      text = 'Waiting for tab.';
    } else if (state.bypass) {
      text = 'Off.';
    } else if (contextRunning && liveAttachedCount > 0) {
      text = 'Active.';
    } else if (fallbackCount > 0) {
      text = 'Active.';
    }

    return {
      ok: true,
      eligible: state.eligible,
      bypass: state.bypass,
      active,
      neutral: active && attachedCount > 0 && isNeutral(state.settings),
      attachedCount,
      fallbackCount,
      failedCount,
      totalCount,
      budgetBypassedCount,
      contextState: state.context ? state.context.state : 'idle',
      text,
      error: state.lastError || '',
    };
  }
})();
