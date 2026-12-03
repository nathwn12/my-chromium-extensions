# ARCHITECTURE — Audio Normalizer (injection + worklet URL contract)

## Frame-targeted injection

- `content-script.js` runs in every frame (`all_frames`). Its `INJECT_PAGE_HOOK`
  sender carries the originating `frameId`.
- `background.js` injects `page-hook.js` (MAIN world) into exactly that frame:
  `target: { tabId, frameIds: [sender.frameId] }`. A call with no sender frame
  (tab-level) defaults to frame 0 only. A frame that disappears mid-call
  returns `{ ok: false, error }` — it never throws.
- Result: a video inside a cross-origin iframe gets its own MAIN-world hook
  in its own frame; the top frame is no longer the only normalized context.

## Worklet URL contract

- The ONLY trusted worklet URL source is the START message from the ISOLATED
  content script, which derives it via
  `chrome.runtime.getURL('audio/normalizer-worklet.js')` and sends it as
  `workletUrl` on every `START`.
- The page-writable DOM attribute `data-tn-worklet-url` is ONLY the
  pending-start fallback (set just before injection so the hook can auto-start
  before the first START arrives). It is consumed once at hook load and
  removed immediately.
- Origin pinning: the hook pins the exact origin of the content-script-set
  attribute value at load. A candidate URL validates only when its origin
  equals the pinned origin AND its path is exactly
  `/audio/normalizer-worklet.js`. A page START naming any other
  `chrome-extension://` id fails closed, as does a missing pinned origin.
  There is no page-relative fallback anymore.
- The hook echoes `gainDb` on every `HOOK_STATUS`/`HOOK_STARTED` and
  re-applies `state.gainDb` to live worklets before reporting; the content
  script corrects any drift with its stored truth, so a page-forged SET_GAIN
  cannot persist past one status cycle.
- A page-defined `window.__tabNormalizerHookV5` never blocks the real hook:
  the hook always installs/overwrites and early-returns only when its own
  `AudioNode.prototype.__tnConnect` patch is already present.
- After `STOP` the DOM pending fallback is ignored (`state.stopped`) until a
  real `START` arrives; the content script additionally posts STOP when a
  disabled tab reports an active hook.

## Site keys (injection contract)

- The canonical site key is the normalized hostname with a leading `www.`
  stripped: `www.example.com` and `example.com` share one record
  (`example.com`). Other subdomains stay distinct: `alice.github.io` and
  `bob.github.io` are different sites.
- Reading adopts a legacy `site:www.<key>` record when the bare key has none
  (`fromLegacy: true`); the old key is kept, and the first write persists
  under the bare key.
- `getLegacySiteKey` is the legacy collapsed form: a read-only fallback
  consulted when no full-key record exists (legacy maps, legacy
  `site:<collapsed>` records). It uses a fixed heuristic suffix list
  (`MULTI_LABEL_SUFFIXES`: `co.uk`, `com.au`, …), not the Public Suffix
  List, so an unlisted multi-label suffix collapses to its last two labels.
- `ancestorSiteKeys` (parent-host exclusions) never yields fewer than two
  labels, and never a two-label key whose last two labels are a heuristic
  suffix: `a.b.example.co.uk` yields `b.example.co.uk` and
  `example.co.uk`, never `co.uk` or `uk`.
- Broadcast tab matching accepts the canonical key or the legacy key.

## Frame targeting (opaque origins)

- `content_scripts` sets `match_origin_as_fallback: true`, so the content
  script also runs in `about:blank`/srcdoc/opaque-origin iframes; MAIN-world
  injection still targets the sender frame (`frameIds: [sender.frameId]`).

## Live enable/disable (no reload)

The toggle must act on the document that is already playing, so "off" can no
longer mean "nothing is installed".

- **`seen`.** A per-site record carries `seen`, set on the first enable and
  never cleared by a disable. It is derived on read (`seen || enabled`), so no
  data migration is needed: a record written before the field existed is seen
  exactly when it is enabled.
- **Registration.** `deriveContentScriptRegistration` matches `seen || enabled`,
  minus `excluded`. A host that was never enabled and is off stays at zero
  cost (no content script, no hook, no registration entry). A seen host keeps
  the `document_start` pair so a later enable needs no navigation.
- **Reservation mode.** On a seen-but-off document the content script injects
  `page-hook.js` (MAIN) and starts nothing: no `AudioContext`, no worklet, no
  observer, no media capture, no listener. The hook is *present and idle* —
  which is all the one-`MediaElementSource`-per-element rule and the
  page-graph patches require, because both must exist before the page creates
  them. The page plays natively and the audio graph is untouched while off.
- **Enable.** `SET_SITE_STATE { enabled: true }` records the flag (and `seen`),
  the background answers `activation: { state: 'live' }`, and its
  `TOGGLE_CHANGED` broadcast makes the content script `START` the hook that is
  already there: `attachExistingMediaElements` captures the playing elements,
  the pre-warmed session routes through the worklet, and one program
  generation is minted. No navigation; `currentTime` is never touched.
- **Disable.** `STOP` is a bypass: `input → output` at 0 dB, the worklet is
  disconnected, the observer stops, and the sessions, sources and dispatcher
  are **kept**. `destroy` is reserved for exclusion and uninstall, and is the
  only path that releases captures — after which the element cannot be
  recaptured in that document and only a reload restores it.
- **First-ever enable.** A host with no hook in the loaded document is the one
  residual reload case, and it is **automatic**: the background records `seen`,
  answers `activation: { state: 'reloading' }`, waits ~500 ms so the popup can
  paint, and calls `chrome.tabs.reload(tabId)` exactly once (a disable, a live
  enable or an exclusion never reloads). If the tab id is missing, the platform
  refuses, or the API is absent, it falls back to the notice
  (`activation: { state: 'reload' }`) and no reload is attempted. This is the
  only navigation the extension ever performs.
- **Verdicts, not silence.** A page-claimed element throws `InvalidStateError`
  on capture and is left unmuted and unmanaged (`__tnWebAudio`), never retried
  in a loop; a suspended context defers capture to the next gesture/play
  event rather than routing into a suspended graph.

## Media routing (restored 5.5.0 architecture, 5.6.2)

The 5.6.x `captureStream` live-tap experiment was reverted in full: it added a
per-element stream tap, a signal probe, source-identity re-taps and a churn
watchdog, and feeds became slow and sticky on scroll and on back-and-forth. The
stable architecture is back:

- **One `createMediaElementSource` per element, ever.** It is captured once,
  cached in `elementSources` for the life of the document, and reused on every
  re-attach (a second call throws `InvalidStateError`). Removed-then-reinserted
  elements reuse the same node; nothing is re-captured.
- **Page-owned media is skipped** (`__tnWebAudio`), and the page's own Web
  Audio graph stays the `connect` patch's business.
- **Disable is a bypass** (`input → output` at 0 dB); the session, its sources
  and the dispatcher are kept, so re-enable is instant. `destroy` — exclusion
  and uninstall — is the only path that releases captures.
- **Known limitation, unchanged from 5.5.0:** cross-origin media without CORS
  approval, DRM/EME media and `srcObject` streams are not routed (they play
  native, or silent if the page's own graph takes them). There is no live
  amplitude probe and no per-source re-tap; a route that cannot carry audio is
  not detected at runtime.

## Session liveness (related)

- Autoplay-policy `resume()` is raced with a 300 ms timeout; click/touch/key
  retry listeners register before the await, and session creation proceeds
  without waiting on a pending resume.
- An injected-but-dead hook (`state.injected && !state.hookAlive`) re-syncs
  through the capped activation retry (`scheduleLivenessResync`), never a busy
  loop.
- The silence-until-routed guard restores the pre-guard muted value only while
  the element is still guard-muted.
- Re-enabling (inactive → active with a prior program) mints one fresh program
  generation and broadcasts exactly one `reset-program`; attach paths never
  mint. Open shadow roots are observed (`attachShadow` patched); closed roots
  are still caught by the `play()` patch.
