> **SUPERSEDED by [Presence Suite](../presence-suite/README.md).** This package is no longer listed or released. Its code and tests stay in-tree for reference and existing installs; published releases and tags are retained. Settings do not migrate: the suite has a new extension ID and new storage keys.
>
> **Migrating:** install the presence-suite native host, load `packages/presence-suite` unpacked, remove this legacy extension, uninstall the legacy host, then configure the suite from scratch.
>
> The suite is not a strict superset. Source-verified gaps:
>
> - **YouTube Music:** this package suppresses the end timestamp for tracks longer than 1800 s, while the suite's detailed clock sends both `start` and `end`; the suite defaults to a minimal uptime clock, so keeping a per-track card requires enabling **Detailed clock** in its options.
<p align="center">
  <img src="icons/icon128.png" width="128" height="128" alt="YouTube Music Presence icon" />
</p>
<h1 align="center">YouTube Music Presence</h1>
<p align="center"><strong>YouTube Music playback appears as one Discord desktop rich-presence activity.</strong></p>

YouTube Music playback appears as one Discord desktop rich-presence activity. The extension reads local page metadata and the real media clock, then sends one activity over Chrome native messaging and Discord desktop IPC. It does not report YouTube video activity or upload browsing data. Presence Suite supersedes this package; it stays here for installs made before it existed.

## Install

Load `packages/youtube-music-presence` unpacked in development, or load the `manifest.json` folder from an unzipped release — the shared walkthrough is in the [root install guide](../../README.md#install). There is no build step.

Presence also needs the native messaging host, registered once. From an unzipped release folder run `node scripts/install-host.mjs`; from the repository root run `node packages/youtube-music-presence/scripts/install-host.mjs`. Requested permissions are declared in [manifest.json](manifest.json).

### Requirements

Windows 10 or 11, Chrome 120 or newer (`minimum_chrome_version` in [manifest.json](manifest.json)), and Node `>=22` per [package.json](package.json) `engines`; the development toolchain is documented in the [root requirements](../../README.md#requirements). Discord desktop must be installed, signed in and running.

## Use

In the extension popup, use the accessible presence switch to turn presence on or off. The choice persists across refreshes and Discord reconnects.

### Presence contract

Only `https://music.youtube.com/` pages are eligible. The activity is type 2 (LISTENING), with the static name `YouTube Music`, track title in `details`, and artist in `state`. `status_display_type: 1` requests that Discord show the state/artist in its member list; this package verifies the outgoing IPC payload, not Discord's rendered UI. The artist line comes from artist anchors, then MediaSession, then a structured JSON-LD author; a byline segment is never read as an artist, so a localized view count cannot be mistaken for one. Start/end timestamps are integer seconds and are emitted only while playing when extraction supplies a real non-negative position and positive duration; elapsed time and duration are never invented. The anchor is the instant the position was sampled, not the instant the activity is sent, so a watchdog tick, a coalesced send or a replay after a Discord reconnect cannot move the progress bar; a future-dated sample stamp is ignored in favour of the worker's receipt time. Because the timer counts wall time and no RPC field carries a playback rate, Discord interpolates the elapsed bar in wall time between sends: a track played faster or slower than 1× cannot literally run at that speed on screen. The worker keeps sends within Discord's five-per-20 s cap, and identical payloads are deduplicated, so the elapsed bar re-anchors on the sends that actually go out. At a non-1× rate the elapsed re-anchors at that cadence; the end stays the real duration. The elapsed reference is biased by half the interval's drift and bounded by the position already played, so the displayed time crosses the real media position instead of always lagging behind it, and a track still at 0:00 reads 0:00. The other end is the real duration at every rate: `end = start + floor(duration)`, so a 3:27 track reads 3:27 at 0.70×, 1× and 1.30× instead of stretching to 4:51 or shrinking to 2:42. Integer-second stamps still leave the elapsed bar up to about 1.1 s off the media position at 1.30× (about 0.4 s at 0.70×); that is the honest bound, not a figure the send budget is loosened to chase. A missing artist falls back to the album, then the `YouTube Music` label.

Two buttons are the only click targets, and the card carries no link fields at all: Discord underlines every linked line and offers no way to link without the underline, so `details_url`, `state_url` and `large_url` are deliberately never emitted and the track title, artist and album stay plain text. The cover is not a link either; its tooltip shows the album when the album is distinct from the visible lines, otherwise the YouTube Music view count when the player bar reports one, and is omitted when neither applies. That tooltip never repeats the track title, and a view count is never treated as an album name. The two buttons repeat the two most valuable doors - "Listen on YouTube Music" for the song and "View album" or "View artist" for the album or artist channel. Every button URL is `https` on `music.youtube.com` and capped at 512 characters, and a link that fails either check is dropped instead of emitted bare. Each target is also shape-checked: a track URL must be a `/watch` page with an 11-character video id, an album URL a `/browse/MPRE` page, and an artist URL a `/channel` page; anything else is dropped rather than repointed. The second button is decided from URLs, never from text, so an album name without an album link never produces a "View album" button.

The only user-facing preference is the persistent presence switch. Transport is fixed to desktop IPC; stored transport, site and application-id settings are ignored. The built-in application id is `1566530911514923188`.

## What changed in 1.2.0

Measured against 1.1.24:

- Sends fell from 8 per 20 s to 5, matching Discord's documented cap.
- Cold-replay samples are published instead of discarded, and withheld totals no longer kill the timer bar.
- Tests: 393.

In user terms: the card stays inside Discord's rate limit, and a replay right after connecting still shows the timer bar instead of dropping it.

## What you get

One LISTENING card with a real media clock, two shape-checked buttons and no uploads.

### Privacy

The extension makes no network requests of its own. It reads the Music page and sends metadata to the local native host; Discord receives the RPC activity. The page and media stream are never modified or captured. If presence is absent, start Discord desktop and sign in, then check the popup's bridge status and run the installer with `--check`.

## Checks

From the repository root, with Bun installed:

```text
bun run --filter youtube-music-presence test
node packages/youtube-music-presence/native/host.mjs --selftest
node packages/youtube-music-presence/scripts/install-host.mjs --check
```

The suite covers Music-only extraction and UI, persistence/reconnect, artist payload, and timestamps through the outgoing activity frame.

## Links

- Root README: [README.md](../../README.md)
- `docs/ARCHITECTURE.md` — extension-to-IPC data flow and activity shape.
- `docs/RESEARCH.md` — evidence and limitations.
- `docs/INSTALL.md` — installation and verification.
- [Troubleshooting](../../TROUBLESHOOTING.md)
- License: [LICENSE](LICENSE) (MIT)

<!-- readme-stub:start -->
<!-- Generated by scripts/readme-stub.mjs; hand-written content belongs outside these markers. -->

## YouTube Music Presence

YouTube Music playback appears as one Discord desktop rich-presence activity.

Package: `youtube-music-presence`

### Commands

```sh
bun run test
bun run selftest
bun run install-host
bun run key
bun run uninstall-host
```

<!-- readme-stub:end -->
