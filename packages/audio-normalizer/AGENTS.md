# AGENTS

## Repo Shape
- MV3 Chromium-only extension (no Firefox). No build step — load this package dir (`packages/audio-normalizer`) as unpacked extension.
- Entrypoints: `background.js` (service worker, `importScripts('shared.js')`), `content-script.js` + `shared.js` (ISOLATED, `document_start`, all frames per `manifest.json`), `page-hook.js` (MAIN world via `chrome.scripting.executeScript`, patches `AudioContext` / `AudioNode.connect` / `HTMLMediaElement.play`), `popup.html`/`popup.js`, `audio/normalizer-worklet.js` (AudioWorkletProcessor loaded by `page-hook.js`).

## Commands
- `node tests/shared.test.js` — unit tests; run when touching `shared.js`. Currently 22/22 pass.
- `node ../../scripts/run-tests.mjs tests` (`npm test`) — the whole package suite (170 tests at this version); run before a release.
- `node qa/feed-transition-qa.cjs` — feed-boundary (reset-program) transitions; pure Node, allowed.
- `node qa/program-boundary-qa.cjs` — page-hook program handoff; pure Node, allowed.
- `bun run typecheck` from the repo root — `tsc --noEmit` with `checkJs` (script declared in the root `package.json`). Dependencies come from the root lockfile (`package.json`/`tsconfig.json` are tracked; only `package-lock.json` is gitignored local-only). Only root `*.js` + `*.d.ts` are checked; `tests/` excluded, `qa/*.cjs` never typechecked.

## Audio Safety (permanent)
- **No audio playback in any test, ever.** Never launch a Chromium instance that can produce sound: no autoplay, no headed browser, no chrome-devtools/MCP audio or traces, and **not even muted playback as a test**.
- All audio verification is **silent**: static/code checks plus offline numeric analysis of captured sample buffers, run in Node with no browser and no audio device (e.g. a worklet DSP simulation harness that stubs `AudioWorkletProcessor`/`registerProcessor`/`sampleRate` and calls `process()` on synthetic `Float32Array` blocks).
- If a browser-based audio check is truly unavoidable, **STOP and escalate for explicit user approval** before launching anything.

## Architecture Gotchas
- `shared.js` is a UMD module and the source of truth for `getSiteKey`, `migrateSiteSettings`, `getContentAction`, `getPopupIndicator`, gain clamp (-12..+12 dB, 0.5 step), and the per-site record helpers (`siteStorageKey` / `normalizeSiteRecord` / `migrateLegacyToRecord`) that the background and content script use at runtime. `getSiteConfig` is a legacy whole-map read helper still called in product on the legacy fallback path (`content-script.js:223,224` legacy-branch compare, `content-script.js:267` legacy fallback in `readStoredConfig`, plus `shared.js:206` inside `migrateLegacyToRecord` which the background and content script call at runtime); the unused legacy whole-map helpers `migrateActiveSites` / `setSiteConfig` / `setSiteEnabled` were deleted; runtime persistence uses per-site `site:<key>` records. `content-script.js` does lifecycle/sync only — **no audio processing**.
- `page-hook.js` runs in MAIN world and **cannot import `shared.js`**. `MIN/MAX_GAIN_DB`, `CHANNEL` (`tab-normalizer-v5`), `PENDING_ATTR` are deliberately duplicated across `shared.js` / `page-hook.js` / `content-script.js` / worklet (see `docs/DELETION_LOG.md`) — do not "dedupe".
- `getSiteKey()` collapses sibling subdomains + handles ccTLDs (`co.uk`, `com.au`, …), localhost, IPs, ports. `content-script.js` ↔ `page-hook.js` talk via `window.postMessage` on `tab-normalizer-v5`.
- Storage: `site:<siteKey>` is source of truth (one top-level key per site holding `{enabled, gainDb, seq, mirror}` in ONE write; cross-site clobber impossible by top-level granularity); legacy `activeSites`/`siteSettings`/`siteToggles`/`siteSeq` are read for migration only (`activeSites` cleared on startup) — preserve those read paths and the `siteToggles` listener. Ordering is last-accepted-write-wins: the background applies an intent's fields to the live record and writes the whole record back in one `set`, bumping the per-site `seq` audit counter; nothing is ever rejected on ordering grounds. Accepted trade: a delayed message that arrives after a newer one wins by arrival, not by action time.
- Feed reset (`docs/SPEC_FEED.md`): the worklet's `reset-program` contract folds `currentAgcDb` into `currentLoudnessDb` (total-clamp bound), zeroes AGC, clears meters/probe/pre-cut/warm, and preserves slow gain/trim/delay/limiter/TP histories/`totalFrames`/target/mode — applied gain never moves at the reset instant. `page-hook.js` sends exactly one `reset-program` per program via generation tokens (`__tnProgramGen` + `elementProgramGenerations` WeakMap, tab-wide `currentProgramGeneration`, per-session `lastResetGeneration`/`pendingResetGeneration`, flushed in `attachWorklet`/`notifySessionStart`). Cold probe is `FAST_ONSET_SECONDS` 0.05 / `FAST_ONSET_TC_SECONDS` 0.08, cut-only `desired = min(slow, probe)`. Never reset at attach time.

## Popup / QA Constraints
- Preserve popup IDs — QA reads them directly: `#hostname`, `#status-pill`, `#status-text`, `#toggle`, `#gain-slider`, `#gain-value`, `#target-slider`, `#target-value`, `#ceiling-slider`, `#ceiling-value`, `#meter-readout`, `#reset-btn`.
- The popup carries six controls (per-site switch, output-trim / loudness-target / limiter-ceiling sliders, Reset, per-site exclude button) and disables the sliders unless the switch is on.

## Git Hygiene
- Run `git status` before committing. `.gitignore` is aggressive (`*.json` outside `package.json`, `manifest.json` and `tsconfig.json`, and `qa/` outputs) — new docs/config are silently ignored; only already-tracked files stay tracked (`tests/` and the tracked `qa/` scripts are not ignored).
- Tracked extension files: `background.js`, `content-script.js`, `page-hook.js`, `popup.js`, `popup.html`, `shared.js`, `manifest.json`, `audio/`, `global.d.ts`, `README.md`, `PRIVACY_POLICY.md`, `STORE_SUBMISSION.md`, `tests/`, `package.json`, `tsconfig.json`. `package-lock.json`, `qa/` fixtures/reports/outputs, `.opencode/` and `node_modules/` stay local.
- Tracked QA scripts: the release gates `qa/loudness-verify.cjs`, `qa/hook-guard-silent.cjs`, `qa/feed-transition-qa.cjs`, `qa/program-boundary-qa.cjs`, plus `qa/generate-icons.py`, `qa/reference-meter.cjs` and the `qa/proof-*.cjs` / `qa/worklet-silent-analysis.cjs` proofs kept as review evidence. Generated `qa/fixtures/`, `qa/loudness-verify.json` and `qa/reference-values.json` are ignored and regenerated by the harnesses.
- Consult `docs/DELETION_LOG.md` before deleting code — it records prior dead-code removals and ISOLATED/MAIN duplication rationale.
