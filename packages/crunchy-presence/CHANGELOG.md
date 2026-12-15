# Changelog

Notable changes to this project. Dates are ISO 8601. This package is local-only and is not published to a registry.

## [Unreleased]

## [1.3.7] - 2026-12-15

- Change: manifest description now marked RETIRED (superseded by Presence Suite). No behavior change; existing installs unaffected.

## [1.3.6] - 2026-12-12

- Change: purge code comments across the package; no behavior change. License headers, tooling directives and compiler type annotations are retained.


## [1.3.5] - 2026-12-08
- Sync vendored UI kit CSS; no behavior change.

## [1.3.4] - 2026-12-04
- The release zip now bundles a Windows x64 Node runtime and a `scripts/setup.cmd` installer: double-click it to register the native host and copy the extension offline, with no Node install or admin rights.


## [1.3.3] - 2026-12-03

## [1.3.2] - 2026-12-03

## [1.3.1] - 2026-12-03

- Stale DOM under a new episode URL is no longer published: the extractor records the URL's episode id as `mediaId` and rejects states whose id conflicts with the frame URL; `readEpisodeUrl` nulls a mismatched episode link.
- Episode handoff holds now expire after 3000 ms and adopt the best available frame instead of clearing.
- A single deterministic identity reporter per tab (top frame, else the trusted subframe with the lowest frameId) replaces merged identity reports, so two frames reporting different ids yield one card.

## [1.3.0] - 2026-11-30

- An ad or player iframe unloading no longer clears a still-playing episode: only the top frame's unload ends the whole tab.
- Presence frames — including clears and pauses — now share a five-per-20-second budget with at least one second between sends.
- Episode timers were 1000x in the future; they now show the real elapsed time. Update the local host with this release too, since it must read the same unit.
- An extension service-worker restart keeps the watched-tab snapshot in session storage; restored cards stay unconfirmed until a fresh player report arrives.
- A temporary missing player during site navigation no longer silences the tab, and player-bar mutations no longer trigger a DOM scan per mutation. Dragging the seek bar no longer floods reports; the completed seek still updates the card.

## [1.2.9] - 2026-11-30

- An episode card whose time has already run out is no longer shown again after Discord reconnects.
- When the player cannot report where you are in an episode, the status line no longer shows a made-up 0:00 position.

## [1.2.8] - 2026-11-28

- The popup and options now use the shared ui-kit: a single accent pair with the kit's tokens and classes, and the switch polyfill is gone in favour of the native `switch` control.

## [1.2.7] - 2026-11-26

- A video playing slower or faster than 1x now refreshes presence on a short 2.5 s cadence while it plays, so the Discord timer stays on the media clock instead of drifting up to ~6 s between 30 s keepalives; normal 1x and paused playback keep the single 30 s keepalive, and the worker's 4/20 s limiter still paces the sends.

## [1.2.6] - 2026-11-26

- A playhead at or past the end no longer stamps a pair whose `end` sits at the sample instant, which Discord rendered as a bare elapsed timer with no total: the playhead is clamped to `duration - 1` s so the end is always in the future while the span stays the real episode length, and a sub-second total carries no timestamps. A same-episode short read no longer rewrites the card's length: a read under half the known length keeps the known total, `knownDurationIdentity` records which episode set it, and a changed episode or a player frame verifying the current episode under an identity that has not set the length yet still accepts a new one.

## [1.2.5] - 2026-11-25

- Episode changes no longer mix one episode's title with another's progress. When the page details and the player update in either order, presence waits for both to report the new episode before publishing, then shows that episode's progress. A replaced player frame still releases that wait when it reports the new episode, and a later replacement of that player keeps progress current. Ads and unrelated frames cannot release the wait or take over the card. After a completed handoff, a late event from the old episode cannot take over the card. A genuine short episode with matching details is not mistaken for an ad. A late media event during navigation can no longer bring back the episode you just left.
- Known limit: an equal-duration handoff with no usable track identity stays held. This version is not browser- or Discord-validated and is not release-ready.

## [1.2.4] - 2026-11-24

- A paused watch tab no longer publishes a card with no timestamps. Pause, idle and tab close share the same null-activity clear, and only a playing candidate publishes; resuming publishes it again.
- A null clear now drops a deferred playing payload and its timer before the immediate send, so a pause cannot leave a queued card that republishes after the clear. A deferred test presence never reaches the host.

## [1.2.3] - 2026-11-18

- The content script stays silent until storage answers, so a switched-off extension sends no message and holds no timer on a cold start, and `pageshow` restarts the poll `pagehide` stopped.
- The options Application ID field shows the stored override only: a fresh install shows an empty field and the diagnostics report `clientId` as `missing`, and clearing an override returns to that state.
- Test presence now honours the synopsis option, and a push the rate limiter defers is no longer recorded as sent.

## [1.2.2] - 2026-11-16

- Native host startup clears inherited `NODE_OPTIONS` so a stale preload cannot prevent Node from starting.

## [1.2.1] - 2026-11-12

- The one-second watch check stops while presence is off and starts again the moment you turn it back on, so a disabled extension does no repeating work in the background.

## [1.2.0] - 2026-11-11

- If the Discord desktop app is not running, presence now falls back to the local arRPC bridge (Discord Web via Vencord) instead of going silent, and switches back on its own — you do not need to change a setting. The desktop pipe stays the primary path and there is no third transport.

## [1.1.0] - 2026-11-10

- Presence availability is now a separate axis from bridge state: a missing Discord pipe, a connect/handshake timeout and a missing native host render as neutral **Waiting** with friendly copy while the raw diagnostic stays in `lastError` and the copyable diagnostics; only a rejected application ID (or a host still hung after three retries) is an error. The host emits a `waiting` status on a dropped pipe, so the pill can no longer stick at Connected after Discord quits, and the toggle always stays operable so presence can be switched off while Discord is absent, sending the authoritative null clear. Activity payloads keep broken artwork as a safe fallback, the synopsis is now opt-in (default off), and an ad break (a playing video far shorter than the known episode) freezes the episode card without a timer instead of rendering ad progress.
- Adversarial repair: keepalives carry a flag and never re-rank the multi-tab winner (`rankAt` only on real events); disabled sends one null clear then stays silent with content media events gated; pause/resume transitions bypass the limiter uncounted; handshake ERROR surfaces its message/code as fatal with no retry until the id changes; a ping with no pong in 10 s marks the bridge disconnected; framing errors reset the decoder so the next frame decodes; `clean` strips bidi/zero-width chars; button URLs over 512 chars are rejected with fallback; metadata trusts the top frame (or same-origin watch frame) only; details/state enforce the 2-char minimum with fallback; URL changes use `popstate`/`hashchange` plus a player-container observer with the poll running only while a video exists; README states ad breaks keep the episode card.

## [1.0.1] - 2026-11-03

- Crunchyroll-only hardening and idle savings: artwork and button URLs are restricted to `https://*.crunchyroll.com` (matching the button rule), the manifest and page-URL predicate are https-only, `crp-state` requires the extension sender id plus a Crunchyroll URL, storage writes dedupe identical payloads (including disabled idle ticks), the content-script poll clears on `pagehide` and skips while disabled, the `#clientId` placeholder meets 4.5:1, and the popup toggle reads "Active".

- Repair pass: the native port is disconnected on every drop so reconnects leak no host process; disabling presence still sends the null clear; the worker sends 4 ordinary updates per 20 s while null clears bypass uncounted on both sides (host backstop 5/20 s); rejected acks reset the send dedupe and retry with 1 s/2 s/4 s backoff; blind loading/discarded signals schedule a 1.5 s clear cancelled by arriving state; `crp-gone` is tab-scoped on `pagehide` and frame-scoped on SPA URL changes so a playing iframe survives; the first hello sends no null clear; the watchdog no longer re-sends idle nulls; boot suppresses the null publish until first state or 60 s; the popup renders `lastSent`; the options test button reports "queued" when queued.

- Restored the original popup/options design; the only carry-over is `#bridgeState.pill { justify-self: start; }` so the status pill hugs its text.

- Latency: normal play/pause/seek/clear lands sub-second — the content script no longer reports on `timeupdate` so position drift never spends the update budget (only the 30 s keepalive plus play/pause/seeking/seeked/ended/ratechange/loadedmetadata report), ordinary payloads are capped at 3 per rolling 20 s with one token reserved for a null clear that flushes immediately, and only a fourth ordinary update inside the same window is coalesced; null clears are delivered through the coalescer, offline payloads are stashed and flushed on the next status/ack, the host backstop is 10 per 20 s so bursts are not double-throttled, and reconnects reset the coalescing window.
- Clearing: closing or navigating away clears within one watchdog tick — top-frame `crp-gone` deletes the whole tab entry, `tabs.onUpdated` drops same-tab navigations away from Crunchyroll at once, and a host connect retry now emits `connected`.
- Reliability: a host flush with the pipe down reschedules instead of stranding the queue, `ack ok:false` records `lastError` without latching the bridge to `error`, the watchdog alarm is only created when absent, and the content script reports again on bfcache `pageshow` with a 30 s keepalive while a video exists.
- Built-in Discord application id, so the extension works with no setup; the options page can override it.
- Direct-link buttons: up to two, `Watch Episode` then `View Series`, with the `Watch on Crunchyroll` fallback for a lone episode link.
- Episode synopsis in presence, layered from JSON-LD, meta tags and DOM text, with boilerplate rejection and 128-character smart truncation.
- `Show episode synopsis in presence` option (default on) and a popup preview of the buttons Discord receives.
- Popup/options toggles are 36x20 switches (track `var(--line)` off / `var(--accent)` on, 16px knob, 16px travel, `prefers-reduced-motion` disables the transition) with `role="switch"` on the enable control, `:focus-visible` ring, and a dimmed `:disabled` state; the popup pill is 20px tall, the header icon loads `icons/icon24.png` at native 24px, the options hero text uses integer line-heights so the 40px icon lands on an integer CSS pixel, and the popup markup reads "Active" statically.
- JSON-LD completeness: `partOfSeries.@id`/`partOfSeason.@id` series links, `TVEpisode.url`/`@id` episode links, a clean episode title that never repeats the series, and an ISO-8601 `duration` fallback when no video element reports one.

## [1.0.0] - 2026-11-02

### Added

- MV3 extension for Chrome 120+ that reports Crunchyroll playback as Discord rich presence.
- `WATCHING` activity with series, season/episode, elapsed/duration, external artwork and one "Watch on Crunchyroll" button.
- Layered page extraction: `mediaSession`, JSON-LD, Open Graph, title patterns, then DOM fallbacks.
- Per-tab state merge with playing-over-paused selection and coalesced updates (4 per 20 s).
- 30 s watchdog alarm and reconnect with backoff for the service worker and the native port.
- Native messaging host with Discord IPC framing, `SET_ACTIVITY`, reply acknowledgement, republish on reconnect, and a `--selftest` mode.
- Protocol validation: type 3 only, 128-character text caps, 2-button cap, millisecond timestamps.
- Options page with Application ID, bridge status, current activity, diagnostics and a test-presence button; popup with an enable toggle.
- Installer and uninstaller for the Chrome/Edge/Brave native messaging registry entries, with `--check`.
- Fixed extension key and derived-ID helper so the host registration survives extension reloads.
- `node --test` suite covering extraction, manifest shape, activity building, framing and the rate guard.
