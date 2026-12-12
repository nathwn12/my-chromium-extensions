# ARCHITECTURE — Audio Suite (injection + worklet URL contract)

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
  `chrome-extension://` id fails closed. There is no page-relative fallback.
- Pin recovery: when no origin is pinned yet (the hook loaded before the
  attribute existed, or a previous instance consumed it), the content script
  re-supplies the attribute before every START and the hook re-reads it once.
  The re-read value establishes the pin; the START payload is then accepted
  only if it names that same origin. A hook that will never see the attribute
  still fails closed with the `WORKLET_URL` error code.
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

## Site families (single registry)

- `shared.js` owns `SITE_FAMILIES`: one product served from several landing
  hosts, with the root key holding the record. Every consumer derives from it;
  no file restates a host list.
- Members: `tiktok.com` (m./vm./vt.), `x.com` (twitter.com), `reddit.com`
  (old.reddit.com), `facebook.com` (m.facebook.com), `youtube.com`
  (m.youtube.com), `twitch.tv` (player.twitch.tv), `instagram.com`,
  `vimeo.com`, `dailymotion.com`.
- `siteHostMatchPatterns` adds each member as an EXACT host pattern (never a
  `*.` wildcard), so enabling a family arms its landing hosts.
- `siteFamilyStorageKeys` gives the content script a read fallback: a landing
  host with no record of its own reads the root record. Writes always use the
  host the user acted on.
- Default exclusions: `music.youtube.com` is excluded whenever its family is
  active or the global default is on, unless the user enabled that exact host.
  It is a separate product and is never normalized implicitly.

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
  are **kept**. `destroy` is reserved for exclusion and uninstall: it stops
  processing, releases the instance, and **parks** each captured graph at that
  same unity path with its context still open. Closing the context or cutting
  the source would silence the element for the rest of the document's life,
  because its one `MediaElementAudioSourceNode` cannot be re-created.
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
  cached in a document-wide registry (`__tnElementSources`, a `WeakMap` shared
  by every instance) and reused on every re-attach (a second call throws
  `InvalidStateError`). Removed-then-reinserted elements reuse the same node;
  nothing is re-captured. A later instance adopts a parked source the same way.
- **Page-owned media is skipped** (`__tnWebAudio`), and the page's own Web
  Audio graph stays the `connect` patch's business. The
  `createMediaElementSource` patch installs at `document_start`, so ownership
  created before the first toggle is recorded instead of mis-captured.
- **Disable is a bypass** (`input → output` at 0 dB); the session, its sources
  and the dispatcher are kept, so re-enable is instant. `destroy` — exclusion
  and uninstall — parks the graph at unity and keeps the context open, so the
  element stays audible and a re-enable re-adopts it without a reload.

## Capture preflight (never capture into silence)

`attachMediaElement` classifies the element before it touches
`createMediaElementSource`. A refused element keeps playing at its native
level, is never muted, and is reported with a reason code:

- `cors-preflight`: cross-origin `src`/`currentSrc` with no `crossOrigin`
  attribute. Web Audio outputs silence for such media by platform design, so
  capture is worse than no processing.
- `drm`: EME media (`mediaKeys` present). Not capturable, never touched.
- `page-owned`: the page already created the element's one source.
- `unsupported`: an unclassifiable source URL.
- `suspended`: a running context is not available yet; capture is deferred to
  the next gesture or playback event, not forced.

Same-origin, `blob:` (MSE-inherited), `data:`, MediaStream (`srcObject`) and
`crossOrigin`-approved sources are eligible. `status()` returns `reasons`
(additive; `unprocessed` keeps its meaning) plus `contextState` and
`workletPinned`.

## Capture and boundary triggers

- Capture runs on `play`, `playing` (an autoplay start never calls `play()`),
  `canplay`, `loadedmetadata`, child-list mutations, `src`/`poster`/`class`
  attribute mutations, and intersection (a visible element is attached first).
- Item boundaries: `play` on a new element, `emptied`, `loadstart`, a
  `currentSrc` change, and a rewind to ~0 s after playback has progressed.
  The rewind case is what a reused TikTok feed element offers, since its
  MediaSource blob URL never changes. Pause, seek and stall stay continuity.
- One reset is minted per item, and only for the element that owns the program;
  overlapping players keep a single window.

## Loudness meter

- Path: worklet `meter` port message → `page-hook` cache and `status().meter` →
  `CONTROL_HOOK` receipt → `GET_DOCUMENT_STATUS.meter` → `#meter-readout`.
- The worklet posts a `meter` message every 12 quanta (32 ms at 48 kHz), and
  only while a `set-metering true` subscription is live: integrated, short-term and
  momentary LUFS, true-peak dB, applied gain, norm gain and user trim. The
  subscription reads the same measurement state the levelling already keeps,
  so enabling it cannot change an output sample.
- `page-hook.js` sets `workletNode.port.onmessage` when it wires a session,
  caches the newest snapshot, and returns it as `meter` from `status()`. START
  enables metering on every wired session; STOP disables it and clears the cache.
- `content-script.js` caches the snapshot out of each `CONTROL_HOOK` receipt
  (same reply that carries `active`/`processing`) and returns it as `meter`
  on `GET_DOCUMENT_STATUS`; non-finite values arrive as `null`.
- `popup.js` polls `GET_DOCUMENT_STATUS` every 200 ms and renders
  `#meter-readout`: short-term LUFS first, then applied gain dB and true-peak dB
  when finite, else an em dash. The worklet posts every 12 quanta (32 ms at
  48 kHz), and the content script refreshes the hook receipt when the cached
  snapshot is older than 150 ms, so the readout trails the audio by roughly a
  quarter second. No extra message type, timer or permission is added. The
  meter row itself is hidden in the popup by CSS
  (`.gain:has(#meter-readout) { display: none; }` in `popup.css`): the
  telemetry path above is retained internally for diagnostics, but no meter
  value is visible to the user. The visible popup controls are the per-site
  switch, the three sliders (output trim, loudness target, limiter ceiling),
  Reset and Exclude.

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

## Per-site target + ceiling

The popup exposes the two numbers the chain already had as constants, per site.
`shared.js` is the single source: `SITE_FAMILIES[].defaultTargetLufs`,
`clampTargetLufs` (-23..-11 LUFS, step 1), `clampCeilingDb` (-6..-0.5 dB, sample-peak ceiling),
step 0.5) and the additive `targetLufs`/`ceilingDb` record fields. A record
written before these fields existed resolves to the -16 default on
read; the stored trim is never rewritten by that resolution.
music.youtube.com resolves as its own family of one: its storage,
registration and control paths never fall back to, expand to, or arm
from youtube.com unless music has its own explicit opt-in record.

| Site | Default target |
| --- | --- |
| every site, including legacy records with no stored target | -16 LUFS |
| limiter ceiling (every site) | -1.0 dB |

Chain: the popup persists through `SET_SITE_STATE { targetLufs }` /
`{ ceilingDb }` to the background record, the content script carries both
on every `START` and applies changes live (`SET_TARGET_LUFS` /
`SET_CEILING_DB`, plus its storage watch), and `page-hook.js` forwards
`set-target-lufs` / `set-ceiling-db` to each worklet port beside
`set-gain-db` — including on attach, so a fresh session starts at the
record values. In the worklet one variable (`ceilingDb`) drives the
limiter threshold, the per-frame headroom cap and the output clip from
the same value; a ceiling change ramps over one 128-frame quantum. The
ceiling bounds output samples by construction (per-sample clip); it is not
a true-peak guarantee — measured intersample peaks (independent cubic
interpolation, hot 0.95-amp sine at +12 trim) reached -5.16 dB against a
-6 dB ceiling at 11 kHz and -2.78 dB against -3 dB at 7 kHz, while sample
peaks stayed at or below the ceiling. The default target is the original
-16 LUFS on every site, including legacy records and Reset; only an
explicit per-site target differs from it.
`targetLufsDb` drives the slow-loop need, the cold probe and the
boost-withheld checks. `reset-program` never resets either knob. Meter
messages carry `targetLufs` and `ceilingDb` additively. Reset in the
popup restores trim 0 and both knobs to their defaults in one write.
