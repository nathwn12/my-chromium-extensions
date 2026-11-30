# Code Deletion Log

## [2026-08-25] Chromium-only streamlining (branch `dev2`)

### Firefox / other-browser code removed
- `popup.html:96-103` — `input[type="range"]::-moz-range-thumb` CSS rule (Firefox-only pseudo-element)
- `content-script.js:457` — `window.AudioContext || window.webkitAudioContext` fallback collapsed to bare `new AudioContext()` (WebKit legacy; Chromium has unprefixed `AudioContext` since Chrome 35)

### Kept on purpose (documented in-code)
- `content-script.js` — `mozPreservesPitch` / `webkitPreservesPitch` writes: Chromium-exposed, writable `HTMLMediaElement` aliases that YouTube's player reads/writes. Not Firefox support — removing them would let YouTube clobber pitch preservation. Comment added above `readPitchState()`.

### Reverb quality fix (not a deletion)
- `dattorro-worklet.js` — repaired the delay-line modulation LFO. Old code clamped the modulated offset to `buf.length - mask` which always equals `1`, so the offset snapped from 336 → 1 (7ms discontinuity / startup click) and then degenerated to a 0↔1 toggle (dead shimmer). Now a smooth ±8-sample triangle around each delay's base offset.

### Impact
- **Files modified**: 3 (`popup.html`, `content-script.js`, `dattorro-worklet.js`) + this log
- **Lines removed**: ~12, **Lines added**: ~15
- **Lint**: `npm run lint` → 0 errors, 0 warnings
- **Verified**: LFO simulation (smooth triangle, no snap), `node --check` on all scripts, Playwright chromium QA harness

## [2026-05-31] Codebase Cleanup Audit

### Dead Functions Removed
- `shared.js:48` — `getSiteKey()` — Never called anywhere in codebase
- `shared.js:80` — `getExactHostKey()` — Never called anywhere (exported but unused)
- `shared.js:114` — `migrateLegacyState()` — Never called anywhere
- `shared.js:127` — `onStorageChanged()` — Never called anywhere
- `shared.js:4` — `module.exports = api` — No consumer requires shared.js; Node.js dead path

### Dead State/Properties Removed
- `content-script.js:21` — `state.recoveryQueued` — Written but never read
- `content-script.js:236,243` — `state.recoveryQueued` set/cleared — Orphaned writes
- `content-script.js:295` — `controller.originalMuted` — Written but never read (restore hardcodes `media.muted = false`)
- `content-script.js:304` — `controller.originalMuted` write in rateHandler — Orphaned write
- `content-script.js:551-555` — Guard block `if (controller.originalRate === undefined)` — Always false; `trackMedia` always sets `originalRate`

### Unused Imports Removed
- `popup.js:16` — `getExactHostKey` — Destructured from `SlowedReverbShared` but never called

### Unused Exports Pruned (shared.js)
- `DEFAULT_SETTINGS` — Internal use only
- `SUPPORTED_HOSTS` — Internal use only
- `clampIntensity` — Internal use only
- `clampSlow` — Internal use only
- `getSiteKey` — Dead function
- `getExactHostKey` — Dead function
- `storageGet` — Internal use only
- `storageSet` — Internal use only
- `migrateLegacyState` — Dead function
- `onStorageChanged` — Dead function

### Unused ESLint Globals Removed
- `eslint.config.mjs:29` — `module: "readonly"` — No longer needed (module.exports path removed)

### Impact
- **Files modified**: 4 (`shared.js`, `content-script.js`, `popup.js`, `eslint.config.mjs`)
- **Lines removed**: ~69
- **Functions removed**: 5 (`getSiteKey`, `getExactHostKey`, `migrateLegacyState`, `onStorageChanged`, `module.exports` branch)
- **State properties removed**: 2 (`recoveryQueued`, `originalMuted`)
- **Dead code block removed**: 1 (guard block in `setMediaPlaybackState`)
- **Exports pruned**: 10 (from 19 down to 9 exports)
- **ESLint globals removed**: 1 (`module`)
- **Lint result**: 0 errors, 0 warnings (unchanged)

### Patterns Worth Standardizing (Not Changed)
- `content-script.js` and `page-hook.js` have overlapping lifecycle event listeners (`pageshow`, `focus`, `popstate`, `hashchange`, `visibilitychange`, YouTube nav events). This is **intentional redundancy** (MAIN-world `page-hook.js` signals via `postMessage`; ISOLATED-world `content-script.js` picks up both direct events and the `postMessage` bridge). Not a duplicate — it's the redundancy that makes the bridge reliable.
- `background.js:150` — `popup.js` sends `persist: true` in `SET_SITE_SETTINGS` message, but the handler in `background.js` never reads this field. Minor dead message property — harmless.
- `background.js:259-280` — `storage.onChanged` listener does its own URL parsing (`new URL(tab.url).hostname`) instead of using `extractHostname` from shared.js. Minor consistency gap.
