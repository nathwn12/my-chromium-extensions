> **SUPERSEDED by [Presence Suite](../presence-suite/README.md).** This package is no longer listed or released. Its code and tests stay in-tree for reference and existing installs; published releases and tags are retained. Settings do not migrate: the suite has a new extension ID and new storage keys.
>
> **Migrating:** install the presence-suite native host, load `packages/presence-suite` unpacked, remove this legacy extension, uninstall the legacy host, then configure the suite from scratch.
>
> The suite is not a strict superset. Source-verified gaps:
>
> - **Crunchyroll:** no synopsis card line or opt-in synopsis setting (the suite builder takes no options); the episode button reads "Watch on Crunchyroll", not "Watch Episode"; the artwork tooltip is series/season-only, not the episode title; no media-ID mismatch guard or bounded frame hold; the worker always sends `transport: "ipc"`, so there is no extension-side arRPC/Discord Web fallback.
<p align="center">
  <img src="icons/icon128.png" width="128" height="128" alt="Crunchy Presence icon" />
</p>
<h1 align="center">Crunchy Presence</h1>
<p align="center"><strong>Show the Crunchyroll episode you are watching as Discord rich presence.</strong></p>

Shows the Crunchyroll episode you are watching as Discord rich presence. Local only: a Chrome MV3 extension reads the page, a small Node native host forwards the activity to Discord over the local Discord IPC pipe, falling back to the optional local arRPC web bridge when no desktop pipe answers, and nothing is uploaded anywhere. Presence Suite supersedes this package; it stays here for installs made before it existed.

## Install

Load `packages/crunchy-presence` unpacked in development, or load the `manifest.json` folder from an unzipped release — the shared walkthrough is in the [root install guide](../../README.md#install). There is no build step. Reload the extension in `chrome://extensions` after pulling changes or replacing a release zip.

### Requirements

| | |
| --- | --- |
| Windows | 10 or 11 (registry entries and named pipes) |
| Chrome | 120 or newer (`minimum_chrome_version` in [manifest.json](manifest.json)) |
| Node | `>=22`, per [package.json](package.json) `engines`; the development toolchain is documented in the [root requirements](../../README.md#requirements) |
| Discord | Desktop app running and signed in; Canary is fine. Discord Web works only through the optional arRPC fallback below |

### Native messaging host

Presence needs a host registered once. From an unzipped release folder:

```
node scripts/install-host.mjs
```

From the repository root instead:

```
node packages/crunchy-presence/scripts/install-host.mjs
```

Registration sets up the host for Chrome (and for Edge and Brave, which share the installer), then prints a PASS/FAIL line per check and the extension ID it registered against. Add `--check` to verify a registration without writing.

**Reinstall the native host from this release.** The timer unit on the wire changed, so a host registered by an earlier version shows wrong episode times. Re-run the installer and reload the extension even if the host is already registered.

The manifest carries a fixed `key`, so the extension keeps the same ID across reloads and machines. The host's `allowed_origins` names exactly that ID. Requested permissions are declared in [manifest.json](manifest.json).

## Use

### What Discord shows

- Activity type **WATCHING**.
- Line 1: the series name (the episode title when the series is unknown); with a synopsis, `Frieren · S1 E5` when both numbers are known.
- Line 2: the episode synopsis when it exists and the setting is on (off by default), otherwise `S1 E5 · 12:34 / 24:00` - season, episode, position and duration.
- A timer: elapsed on the left, remaining on the right, driven by start/end timestamps. Omitted while paused.
- Artwork: the episode image from Crunchyroll, handed to Discord as an external `https` URL. A missing or invalid image simply falls back to the Discord application icon; the card is never broken.
- Up to two buttons: **Watch Episode** and **View Series**, pointing at the episode and series pages. A lone episode link is labelled **Watch on Crunchyroll**, and the phase-1 button remains when no direct link is found.

The card's title is the name of the Discord application behind the presence: `Crunchyroll` by default, and whatever application the options page points at.

### The built-in application

Discord only accepts `SET_ACTIVITY` from an IPC connection that identifies a Discord application (`client_id`); there is no anonymous presence path, so every card is titled by an application. This repository bundles the owner's local application `Crunchyroll` (id `1566530911514923188`), so there is no setup step: install the host, load the extension, and presence works. The ID is a public identifier, not a secret — it is the number on an application's General Information page and grants nothing by itself.

### Changing the application

The options page carries one **Application ID** field, pre-filled with the built-in ID. Saving a different 17 to 20 digit ID stores an override and reconnects the bridge to that application. The card's title is the application's name, so the name follows whichever ID is in force. Saving the built-in value, or clearing the field and saving, removes the override and restores the built-in application.

### Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Discord shows the wrong app name | The options page holds an override naming another Discord application; the card is titled by that application | Clear the field and save to return to the built-in `Crunchyroll`, or save the intended application's ID |
| Presence never appears | Discord is not running, activity sharing is off, or the host is not registered | Discord → Settings → Activity Privacy → turn on **Share your detected activities**; confirm the desktop app (not the browser) is running and signed in; run `node packages/crunchy-presence/scripts/install-host.mjs --check` and expect PASS on every line |
| Host not found | The folder moved after install, or Chrome still holds the old host registration | Re-run `node packages/crunchy-presence/scripts/install-host.mjs`, then reload the extension on `chrome://extensions` |
| Stops after the tab sleeps | Chrome suspends background tabs and the service worker, so no new state arrives | The 30 s watchdog alarm reconnects the worker, and the host republishes the last activity on reconnect; wake the tab and the next media event restores live state |
| Ads or no video | An ad break is recognised by a playing video much shorter than the episode length already seen for that tab; the episode card is frozen with no timer until the episode resumes | Wait for the episode to resume; the ad never renders as episode progress |
| Popup says Waiting | Discord is not running, or the native host is not installed. This is not an error: presence resumes by itself when Discord starts | Start the Discord desktop app. If the message mentions the installer, run `node packages/crunchy-presence/scripts/install-host.mjs` and reload the extension. Turning the toggle off always works |

## What you get

A local-only WATCHING card that follows the episode, with the page read but never modified.

### Transport: Discord desktop first, arRPC fallback

Dated 2026-11-10. Discord IPC over the desktop app's local pipe is the primary transport. The arRPC bridge is an optional fallback for Discord in the browser; it is never required, and there is no third transport.

Primary path: the host scans `\\.\pipe\discord-ipc-0` through `-9` and speaks Discord IPC on the first pipe that completes a handshake.

Optional web fallback: `127.0.0.1:6463-6472` is the loopback WebSocket that Vencord's `WebRichPresence (arRPC)` plugin forwards into a browser Discord client, so someone running Discord Web can still get presence. It is used only when no desktop pipe answers, so it costs nothing when the desktop app is running.

The extension opens one native port; the host chooses the transport per `hello` (`transport: "auto" | "ipc" | "arrpc"`, missing means `"auto"`). `auto` tries the pipes first and only reaches arRPC when none answers; the answering pipe may itself be owned by arRPC when the desktop app is absent (live auto proof 2026-11-10: default `hello` connected `discord-ipc-0` owned by arRPC and the bridge received `socketId: 11`). Forced `ipc` never touches the network; forced `arrpc` always uses the WebSocket and never touches the pipes. The status frame reports the chosen `transport: "discord-ipc" | "arrpc"`. Absence of either transport is `waiting`, never an error; only a rejected application ID (or a host still hung after three retries) is an error.

### Privacy

- The extension makes no network requests of its own. It reads the Crunchyroll tab you have open and talks to the native host over Chrome native messaging.
- The native host makes no network requests on the desktop path: it writes `SET_ACTIVITY` frames to Discord's local named pipes. On the fallback path it opens a WebSocket to `127.0.0.1` (this machine only) for arRPC.
- No telemetry, no analytics, no remote config, no update check.
- Settings and the last extracted page state stay in `chrome.storage.local` / `chrome.storage.session` on this machine. The diagnostics on the options page are local text that you copy yourself.
- Artwork URLs are handed to Discord, which fetches them. That request is Discord's, not the extension's.
- The page is read, never modified. The DRM video is never inspected or captured; only element state (position, duration, paused, playback rate) is read.

## What changed in 1.3.0

Measured against 1.2.9:

- Episode timers were 1000× in the future; they are now correct. The timer unit is on the wire, so the local native host must be reinstalled from this release — see the bold note under Install.
- Sends went from 4 plus uncapped clears to 5 per 20 s including clears.
- Tests: 269.

In user terms: an ad or a player switching out no longer clears the card for an episode that is still playing, and a background suspend no longer makes the extension forget which tab is being watched.

## Checks

From this package directory:

```sh
bun run test
bun run selftest
```

The first runs the test suite. The second exercises the host end to end against an in-process fake Discord pipe and prints JSON with an `ok` flag.

## Links

- [Root README](../../README.md)
- Native host uninstall: `node packages/crunchy-presence/scripts/uninstall-host.mjs`, then remove the extension from `chrome://extensions`.
- `docs/ARCHITECTURE.md` — data flow, message contract, framing, rate guard, extraction layers.
- `docs/RESEARCH.md` — dated sources behind the protocol and selector choices.
- [Troubleshooting](../../TROUBLESHOOTING.md)
- `AGENTS.md` — repository rules.
- License: [LICENSE](LICENSE) (MIT)

<!-- readme-stub:start -->
<!-- Generated by scripts/readme-stub.mjs; hand-written content belongs outside these markers. -->

## Crunchy Presence

Show the Crunchyroll episode you are watching as Discord rich presence.

Package: `crunchy-presence`

### Commands

```sh
bun run test
bun run selftest
bun run install-host
bun run key
bun run uninstall-host
```

<!-- readme-stub:end -->
