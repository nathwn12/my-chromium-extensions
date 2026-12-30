# Changelog

Notable changes to this project. Dates are ISO 8601. This package is local-only and is not published to a registry.

## [Unreleased]

## [1.3.9] - 2026-12-30

- Fix: fall through from arRPC to IPC and raise handshake and pong budgets.

## [1.3.8] - 2026-12-24

- Removed code comments and redundant documentation. No behaviour change.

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

## [1.3.0] - 2026-11-30

- An ad or player iframe unloading no longer clears a still-playing episode: only the top frame's unload ends the whole tab.

## [1.2.9] - 2026-11-30

- An episode card whose time has already run out is no longer shown again after Discord reconnects.

## [1.2.8] - 2026-11-28

- The popup and options now use the shared ui-kit: a single accent pair with the kit's tokens and classes, and the switch polyfill is gone in favour of the native `switch` control.

## [1.2.7] - 2026-11-26

- A video playing slower or faster than 1x now refreshes presence on a short 2.5 s cadence while it plays, so the Discord timer stays on the media clock instead of drifting up to ~6 s between 30 s keepalives; normal 1x and paused playback keep the single 30 s keepalive, and the worker's 4/20 s limiter still paces the sends.

## [1.2.6] - 2026-11-26

- A playhead at or past the end no longer stamps a pair whose `end` sits at the sample instant, which Discord rendered as a bare elapsed timer with no total: the playhead is clamped to `duration - 1` s so the end is always in the future while the span stays the real episode length, and a sub-second total carries no timestamps. A same-episode short read no longer rewrites the card's length: a read under half the known length keeps the known total, `knownDurationIdentity` records which episode set it, and a changed episode or a player frame verifying the current episode under an identity that has not set the length yet still accepts a new one.

## [1.2.5] - 2026-11-25

- Episode changes no longer mix one episode's title with another's progress. When the page details and the player update in either order, presence waits for both to report the new episode before publishing, then shows that episode's progress. A replaced player frame still releases that wait when it reports the new episode, and a later replacement of that player keeps progress current. Ads and unrelated frames cannot release the wait or take over the card. After a completed handoff, a late event from the old episode cannot take over the card. A genuine short episode with matching details is not mistaken for an ad. A late media event during navigation can no longer bring back the episode you just left.

## [1.2.4] - 2026-11-24

- A paused watch tab no longer publishes a card with no timestamps. Pause, idle and tab close share the same null-activity clear, and only a playing candidate publishes; resuming publishes it again.

## [1.2.3] - 2026-11-18

- The content script stays silent until storage answers, so a switched-off extension sends no message and holds no timer on a cold start, and `pageshow` restarts the poll `pagehide` stopped.

## [1.2.2] - 2026-11-16

- Native host startup clears inherited `NODE_OPTIONS` so a stale preload cannot prevent Node from starting.

## [1.2.1] - 2026-11-12

- The one-second watch check stops while presence is off and starts again the moment you turn it back on, so a disabled extension does no repeating work in the background.

## [1.2.0] - 2026-11-11

- If the Discord desktop app is not running, presence now falls back to the local arRPC bridge (Discord Web via Vencord) instead of going silent, and switches back on its own — you do not need to change a setting. The desktop pipe stays the primary path and there is no third transport.

## [1.1.0] - 2026-11-10

- Presence availability is now a separate axis from bridge state: a missing Discord pipe, a connect/handshake timeout and a missing native host render as neutral **Waiting** with friendly copy while the raw diagnostic stays in `lastError` and the copyable diagnostics; only a rejected application ID (or a host still hung after three retries) is an error. The host emits a `waiting` status on a dropped pipe, so the pill can no longer stick at Connected after Discord quits, and the toggle always stays operable so presence can be switched off while Discord is absent, sending the authoritative null clear. Activity payloads keep broken artwork as a safe fallback, the synopsis is now opt-in (default off), and an ad break (a playing video far shorter than the known episode) freezes the episode card without a timer instead of rendering ad progress.

## [1.0.1] - 2026-11-03

- Crunchyroll-only hardening and idle savings: artwork and button URLs are restricted to `https://*.crunchyroll.com` (matching the button rule), the manifest and page-URL predicate are https-only, `crp-state` requires the extension sender id plus a Crunchyroll URL, storage writes dedupe identical payloads (including disabled idle ticks), the content-script poll clears on `pagehide` and skips while disabled, the `#clientId` placeholder meets 4.5:1, and the popup toggle reads "Active".

## [1.0.0] - 2026-11-02

- MV3 extension for Chrome 120+ that reports Crunchyroll playback as Discord rich presence.
