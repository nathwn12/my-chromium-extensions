<p align="center">
  <img src="icons/icon128.png" width="128" height="128" alt="Presence Suite icon" />
</p>
<h1 align="center">Presence Suite</h1>
<p align="center"><strong>One MV3 extension and one native messaging host publish Discord rich presence for two sites.</strong></p>

One MV3 extension and one native messaging host publish Discord rich presence
for two sites: **YouTube Music** (Listening) and **Crunchyroll** (Watching).

**What it replaces.** Presence Suite supersedes the two single-site extensions:

- **YouTube Music Presence** — music-only cards, the `ytmp-*` messages and
  `ytmpStatus` storage keys, and the `com.nathwn12.youtube_music_presence` host.
- **Crunchy Presence** — WATCHING cards, the `crp-*` messages and `crpStatus`
  storage keys, and the `com.nathwn12.crunchy_presence` host.

Both sites now share one extension, one worker, one send budget and one native
host. The per-site extraction rules were kept: YouTube Music still reads its
player bar and media session; Crunchyroll still merges top-frame metadata with
player-iframe video state per tab. Neither site's built-in Discord application
ID changed.

## Install

Load `packages/presence-suite` unpacked in development, or load the `manifest.json` folder from an unzipped release: the shared walkthrough is in the [root install guide](../../README.md#install), which covers both paths. There is no store listing, and no build step. The extension is local-only and never uploads anything.

The native messaging host is registered once. From this package directory:

```sh
node scripts/install-host.mjs
node scripts/install-host.mjs --check --json
```

The installer writes `host.cmd` and `host-manifest.json` into a per-user local application-data folder named `presence_suite` and registers the host for Chrome, Edge and Brave. It derives the extension ID from the manifest key, so the registration is tied to this unpacked copy. From an unzipped release folder run `node scripts/install-host.mjs` instead; from the repository root, prefix the path with `packages/presence-suite/`.

### Requirements

Chromium 120 or newer and the Discord desktop app, signed in and running on Windows 10 or 11. The installer needs a Node runtime: the package declares `>=22` in [package.json](package.json) `engines`, and the repository's development toolchain is documented in the [root requirements](../../README.md#requirements). The native host name is `com.nathwn12.presence_suite`; one host speaks both application IDs, selected by the source registry in [config.js](config.js).

## Use

### Per-site knobs

Both sources are **on by default**; [config.js](config.js) `enabledMap` defaults each missing switch to on. No configuration is needed for a fresh install.

- The popup lists both sources. Each row has its own switch: turning one off stops that site's card and leaves the other site running. The pill at the top shows the shared bridge state and the reason line shows friendly status copy.
- Settings (the options tab) has an enabled switch and an optional application ID for each source, plus a read-only diagnostics block. An application ID is 17-20 digits; leave it empty to use that source's built-in ID. The Display switches are described below.
- The worker reads the switch map from `storage.local` immediately, so a change in either surface takes effect without a reload.

Storage keys are new and shared: `enabled` is a map
(`{ crunchy: true, "youtube-music": true }`) in local storage,
`presenceStatus` holds the last published status, and `presenceTabs` is the
session-storage tab snapshot used across service-worker restarts. The full
key/area table, including the clock, display and remembered-total keys, is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#storage).

**Migration note:** the old `crpStatus` and `ytmpStatus` records are left
untouched. The first release does no auto-migration and does not delete them;
a clean install starts with the new keys and both switches on.

### Display settings

Settings keeps one `displaySettings` record in local storage.
The YouTube Music switches and the Crunchyroll switches are separate:

- **Detailed clock** (YouTube Music only) — on by default. On, the card sends
  the real track length as `start` and `end` and tracks the position
  inside the track.
- **Listen button** (`Listen on YouTube Music`) — off by default.
- **Album / artist button** (`View album` / `View artist`) — off by
  default. Off, the second button is simply absent; with both button switches
  off there is no `buttons` field at all.
- **Crunchyroll timestamps, watch button and series button** — on by
  default. Each switch controls only its own Crunchyroll field.

The record is remembered across browser restarts. Defaults apply field by
field: a missing or unreadable field falls back on its own rather than
discarding the whole record, so a partial or corrupt stored value still gives
the detailed clock and both YouTube Music buttons off, and the Crunchyroll
buttons and timestamps on, unless a field was saved explicitly.

### Timing

There are two clock modes, chosen by the Detailed clock switch in Settings:

- **Minimal** sends only `start`, never `end`. Discord treats that
  as an open-ended uptime timer: one listening clock keeps counting across
  song changes, next, loops and repeats. A pause or a silent gap under 30
  seconds keeps the same start visible; after 30 continuous seconds without
  playback the timer is hidden and the next listen starts from 0:00. The anchor
  belongs to the listening session, not to a track identity, and is stored in
  `chrome.storage.local` under `listenSession`. While playback is continuous,
  or inside the 30-second stop window, the same anchor survives a service-worker
  suspension, an extension reload and a browser restart; a session already past
  that window is not revived. With no stable identity no timer is sent rather
  than a guessed one.
- **Detailed (default)** sends `start` and `end` around the real track length and
  tracks the position inside the track; at the end of a pass the pair
  re-anchors to the next loop. With no cover art, a distinct album is named
  beside the artist in the secondary text; with artwork the album stays the
  cover tooltip.

When playback stops, no "Paused" text is invented. In minimal mode the last
known track stays on the card and the uptime clock keeps counting for 30
seconds (`LISTEN_GRACE_MS`); a pause inside that window keeps the same
`start` on the wire. After 30 continuous seconds without playback the timer is
hidden and the anchor is cleared, so the next play starts a fresh 0:00. In
detailed mode (the default) a pause makes the source ineligible, so the card is
cleared at once. In minimal mode the activity is cleared entirely after 5
minutes (`IDLE_CLEAR_MS`) instead of broadcasting a stale song all evening. Both stages are computed from stored timestamps, so a
worker that wakes late lands in the right stage without a timer: boot, reconnect
and storage hydration keep a live session inside the 30-second window and do
not revive one already past it. A continuing play refreshes the stored stamp at
most once every 5 seconds (`LISTEN_PERSIST_INTERVAL_MS`); transitions write at
once, and the 30-second window absorbs that staleness. Because `storage.local`
outlives the browser session, continuity is limited to that window: a browser
opened later finds a `lastSeenMs` past it, so the next play starts a fresh clock
instead of reviving yesterday's timer. No opt-in is needed to get no
cross-session continuity; just leave the music paused or stop playing. The
remembered mode setting itself also survives restarts in `storage.local`. Both
modes still need a playing tab with a positive duration and a measured position
before any timestamps go out.

Once a track or episode has published a timed card, the worker remembers its
last known total in local storage (`trackTotals`: up to 1000 tracks, no
expiry, ~80 KB at ~80 bytes each — no extra storage permission). At the ceiling
the least relevant track goes: play count decayed with a 90-day half-life, so
relistening beats mere recency. A cold sample with no total rebuilds with that
remembered value, so in detailed mode the first card shows the full length
instead of a bare 0:00; a live total replaces it only with ownership evidence - a near-zero
playhead on a freshly owned source or a coherent new identity. A stale read
mid-track keeps the remembered total on the outgoing card and in the cache.
After a reconnect the host replays the last activity only while its end
is still in the future, since an expired pair reaches Discord as an elapsed-only
card. A minimal activity has no end, so the replay guard does not apply to it.

## What changed in 1.4.0

Measured against 1.3.2, this release cuts Discord traffic and recovers faster:

- Frames to Discord fell from 8 per 20 s, of which 3 were silently dropped, to 5 per 20 s at least 1 s apart — Discord's documented cap — and clears are now counted instead of bypassing it.
- Worst-case presence recovery after a Discord restart fell from 30 s to 5 s.
- A worker restart in the middle of a track now produces 1 card frame instead of 0; the timestamps are stripped rather than publishing a stale clock.
- Saved application-ID overrides went from 0 of 2 fields having any effect to 2 of 2, and changing one reconnects the bridge.
- The YouTube source no longer runs a full extraction on every tick: 6 runs across 6 ticks became 0.
- Tests went from 158 to 177, plus 10 native-host selftest checks.

In user terms: cards return within 5 s of a Discord restart instead of up to 30 s, a mid-track restart keeps the card but drops the clock, both application IDs in Settings now take effect and reconnect the bridge, and YouTube Music presence costs no repeated extraction work.

## What you get

One host for both sites, one switch per source, and a card that follows the
playing tab without uploading browsing data.

### Privacy

Presence Suite is local-only: it reads page metadata from the two enabled sites
on this machine and sends the activity through Chrome native messaging to the
local host, which writes it to Discord over desktop IPC. It never uploads
browsing data, runs analytics or contacts a remote server. Settings stay in
`chrome.storage.local`; see [PRIVACY_POLICY.md](PRIVACY_POLICY.md) for the full
policy.

### Permissions

The permissions and host permissions requested by this build are declared in
[manifest.json](manifest.json). Raw native diagnostics stay in
`status.detail` for the options diagnostics block; the UI only renders the
friendly copy from [bridge-status.js](bridge-status.js).

## Checks

From this package directory:

```sh
bun run test
bun run selftest
node scripts/install-host.mjs --check --json
```

`bun run test` runs the package test suite.
`bun run selftest` exercises the native host against fake Discord IPC and arRPC pipes and prints a PASS line per check.
`node scripts/install-host.mjs --check --json` verifies the host registration without writing and prints each check as JSON.

## Links

- Root README: [README.md](../../README.md)
- Native host installer: [install-host.mjs](scripts/install-host.mjs)
- Worker, messages and storage: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Host setup: [docs/INSTALL.md](docs/INSTALL.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- License: [LICENSE](LICENSE) (MIT)

The popup and options styles are vendored in `ui-kit/` from `packages/ui-kit` at
copy time; there is no build step for extensions. When the shared kit changes,
update every vendored copy (this package, `packages/ui-kit` and each sibling
extension) so they stay in sync.

<!-- readme-stub:start -->
<!-- Generated by scripts/readme-stub.mjs; hand-written content belongs outside these markers. -->

## Presence Suite

One MV3 extension and one native messaging host publish Discord rich presence for YouTube Music (Listening) and Crunchyroll (Watching).

Package: `presence-suite`

### Commands

```sh
bun run test
bun run selftest
bun run install-host
bun run key
bun run uninstall-host
```

<!-- readme-stub:end -->
