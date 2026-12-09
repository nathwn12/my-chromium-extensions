# Slowed Reverb Audio — Chrome Extension

Plain MV3 extension. No build/bundle. No TS. Vanilla ES2020. Files are the source.

## Product guardrails (user mandates — do not violate)

- **Chromium/Brave only. No Firefox, no WebKit.** Never add other-browser code back.
- **Fewer knobs is better.** Popup ships exactly eight controls: speed slider, reverb intensity slider, Active toggle, reset button, Export sections button, Import sections button, settings button, and the hidden import file input. Do not add other controls.
- **As-is is already good; instant, low footprint, just works, zero headaches.** Don't refactor working code for polish.
- **Work on a dedicated branch (`dev2` style), never on `main`** — user: "at all costs." `main` stays stable until explicit merge.

## Entrypoints

| File | Loading | Role |
|------|---------|------|
| `background.js` | `importScripts('shared.js', 'player-actions.js')` (service worker) | Storage, tab coordination, script injection |
| `content-script.js` | manifest `content_scripts` `js` array, `document_start` | AudioContext, media capture, rate watchdog |
| `shared.js` | `<script src>` in popup, `importScripts` in SW, manifest `js` in CS | `globalThis.SlowedReverbShared` helpers |
| `page-hook.js` | `chrome.scripting.executeScript` with `world: 'MAIN'` | Lifecycle signals via `postMessage` (`__slra: true`) |
| `popup.js` | `<script src>` in `popup.html` | Sliders, power toggle, live polling (1s interval) |
| `dattorro-worklet.js` | `chrome.runtime.getURL` → `audioWorklet.addModule` | Dattorro plate reverb `AudioWorkletProcessor` |

## Architecture

- **Content script is idempotent**: sentinel `globalThis.__slowedReverbAudioContent`; if present with `.refresh`, calls it and returns early. Prevents double-injection from SPA re-navigation.
- **`page-hook.js` runs in MAIN world** (separate JS realm from content script), signals via `window.postMessage` with `__slra: true`. Content script listens for `SLRA_PAGE_HOOK_READY`, `SLRA_PAGE_REVIVE`.
- **Audio pipeline**: `media.captureStream()` → `AudioContext.createMediaStreamSource()` → dry gain + Dattorro `AudioWorkletNode` → limiter (`DynamicsCompressor`: threshold -1.5 dBFS, ratio 20, knee 0, attack 0.001) → master gain → `destination`. Without a limiter the mix goes straight to master gain; it is skipped when the context offers no `createDynamicsCompressor`.
- **Mute semantics** (attach/teardown paths in `content-script.js`): the graph attaches only when the tab is eligible, not bypassed, and settings are non-neutral (`slow != 1` or `reverb > 0`). At neutral settings the graph tears down: the element is unmuted and its rate/pitch return to the captured originals (rate 1 in practice). While attached, `media.muted` is `true` to prevent double audio from element + destination. Bypass (power off for the tab) detaches the graph and unmutes the element the same way.
- **Capture fallback**: when `captureStream` is unavailable, throws, or attach/rebuild fails — and for protected (DRM) media, which is never captured — the controller enters fallback (`controller.fallback`): speed and pitch are applied through `element.playbackRate`/`defaultPlaybackRate` with `preservesPitch = lockPitch`, the element is left unmuted by the extension, and reverb is bypassed. Speed changes update the element rate live. When attach later succeeds, fallback exits first (original rate restored while the element is muted) and the graph then applies its rate. Raising reverb from 0% primes the tank in chunks of at most 512 samples per worklet `process()` block, never in one synchronous replay.
- **Rate watchdog**: 2s `setInterval` corrects playback rate if it drifts >0.02 from target. Restarts on eligible/bypass transitions.
- **SPA navigation**: handles `yt-navigate-*`, `spfdone`, `popstate`, `hashchange`, `visibilitychange`, `pageshow`, `focus`, plus `MutationObserver` (50ms debounce). Both MAIN-world (`page-hook.js`) and ISOLATED-world (`content-script.js`) listen — intentional redundancy, not a duplicate.
- **`mozPreservesPitch`/`webkitPreservesPitch`** are set alongside `preservesPitch` in `readPitchState`/`applyPitchState`/`setPreservesPitch`. They are Chromium-exposed, writable aliases that YouTube's player reads/writes — **do not remove** (in-code comment explains).
- **Worklet modulation LFO**: modulated delays sweep a triangle of ±8 samples around `modDelay1.base`/`modDelay2.base` (fields `modDepth`, `modPhase`, `modDir`), stepped every 2048 samples. Deliberate shimmer; don't "simplify" it away. Rest of the worklet is a faithful Dattorro (delay constants match the 1997 paper).

## Activation

- **Supported hosts** (`shared.js:SUPPORTED_HOSTS`): `music.youtube.com` only (owner order 2026-11-02 — YouTube Music only).
- ~~`m.youtube.com`~~ removed (owner order 2026-11-02 — YouTube Music only): no longer in `manifest.json` `host_permissions` or `content_scripts.matches`, and never in `SUPPORTED_HOSTS`. Do not re-add any non-Music YouTube host without an explicit owner order.

## Storage

- `chrome.storage.local` for persistent keys: `siteSettings`, `siteToggles`, `playerActions` (saved From-To sections), plus the local operator marker `devSectionImport` and receipt `devSectionImportSummary`. `chrome.storage.session` holds per-tab session settings under `tabSessionById` so they survive service-worker restarts; the in-memory `Map` is the fallback when session storage is unavailable. Read-modify-write, not atomic (`getStoredSiteSettings`/`setStoredSiteSettings` do `get` then `set`); section saves are serialized by `playerSectionSaveChain`. `siteSettings` writes broadcast `APPLY_LIVE_SETTINGS` to matching tabs via `storage.onChanged`, so one tab's speed/reverb change lands live in the others.
- Tab bypass stays an in-memory `Map` (`tabBypassById`) backed by the persisted `siteToggles` entry; per-tab session settings live in `tabSessionById` and persist to `chrome.storage.session` under `TAB_SESSION_KEY`. Stored site settings still beat a stale tab session; a session-only (siteKey-less) patch is used when no stored settings exist for the site.
- Users can export/import saved sections from the popup (`IMPORT_PLAYER_SECTIONS` message → the same `importPlayerSections` merge as the operator import: validated, capped at the shared `SAVED_LIMIT` of 1000, existing entries preserved, invalid files write nothing).
- **Local section import (operator only):** drop a gitignored `.dev/section-import.json` (`{ "sections": [...] }`) into this package and reload the unpacked extension. The worker merges it once at startup, keyed by the file's SHA-256 in `chrome.storage.local.devSectionImport`. It preserves every existing id, refuses an invalid entry or a merge past the shared `SAVED_LIMIT` of 1000, and injects a hidden `documentElement.dataset.slraImportSummary` receipt (counts and digest, never ids) into an open `music.youtube.com` tab. No runtime message, page or popup route reaches the .dev file; the popup import shares the same merge function. Never commit the file or a song id.

## Tab rehydration

- Service worker rehydrates all eligible tabs on `onStartup` / `onInstalled`.
- Concurrency limit: **5 tabs at once** (`CONCURRENCY` const in `background.js`). Sequential `pushTabState` per slot.

## Commands

```
bun run lint                          # eslint (flat config eslint.config.mjs) — expect 0 errors, 0 warnings; skips qa/ (ignored in config)
node --check <file>.js                # syntax check per script (no build step exists)
```

## Verification safety

- **No audio playback in any test, ever.** Do not launch any Chromium that can produce sound: no autoplay, no headed browser, no chrome-devtools MCP audio, and no muted-playback "audio test" either. A browser-based audio check is not permitted; if one is ever truly unavoidable, STOP and get explicit user approval before running it — never run it first and report afterwards.
- Verification is **static and numeric only**: `bun run lint`, `node --check <file>.js`, unit tests, and offline numeric analysis of captured sample buffers that are never connected to a destination or device (`OfflineAudioContext`, or a worklet driven straight into a `Float32Array` from a plain Node harness with `AudioWorkletProcessor`/`registerProcessor`/`sampleRate` stubbed).
- CPU evidence is the **browser usage gauge** (Chrome/Brave Task Manager, `Shift+Esc`) — a human-read gauge, not a benchmark. Do not add or run a bespoke CPU benchmark harness.

## QA

- `qa/headless-repro.js` is a fixture-driver module, not a standalone test.

## Editing `.js` files — environment gotcha (important)

- The `edit`/`write` tools in this workspace **auto-reformat `.js` files on write** (single→double quotes, full-file re-wrap): a 3-line edit became a +200/−125 noise diff. Always check `git diff --stat` after touching a `.js` file.
- For surgical `.js` edits, apply them via shell (e.g., python). Git autocrlf keeps the working tree on CRLF: normalize `\r\n` → `\n` before string-matching, then write back (LF is fine; `git diff` normalizes).
- `popup.html`/`.md` files are not reformatted — the quirk is `.js` only.

## .gitignore quirks

- Ignores `*.md`, `*.json`, `*.zip`, `/.agnes/`, `/output/`, `/user-data/`, `/.dev`, `/.prod`. Tracked source files are carved out by explicit exceptions; an ignored type is not automatically local-only.
- `qa/` holds tracked source scripts (fixture driver, proof and offline harness modules). It is no longer ignored; there is no generated output under `qa/`.
- Tracked `.md` exceptions: `README.md`, `CHANGELOG.md`, `AGENTS.md`, `PRIVACY_POLICY.md`, `STORE_SUBMISSION.md`, `docs/RESEARCH.md`. The untracked, ignored `docs/DELETION_LOG.md` stays local.
- **`manifest.json` and `package.json` are tracked** — changes appear in `git status`. The lockfile is the workspace's single `bun.lock` at the repo root; this package has none of its own.
