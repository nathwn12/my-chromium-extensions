<h1 align="center">my-chromium-extensions</h1>

<p align="center"><strong>Three Manifest V3 Chromium extensions: per-site loudness, slowed reverb, and Discord presence.</strong></p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg"></a>
  <a href="https://github.com/nathwn12/my-chromium-extensions/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/nathwn12/my-chromium-extensions/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-informational">
</p>

Three listed Chromium extensions: per-site loudness, slowed reverb, and Discord rich presence for YouTube Music only plus Crunchyroll. Nothing is published to a store; load unpacked from this checkout or from a release zip.

## Quick Start

1. Open `chrome://extensions` (or the Edge/Brave equivalent), turn on Developer mode, and choose **Load unpacked** on `packages/<name>` in this checkout (or the folder holding `manifest.json` in an unzipped release).
2. **Presence Suite only:** register its native host once — from this checkout run `node packages/presence-suite/scripts/install-host.mjs`; from an unzipped release, double-click `scripts/setup.cmd`. Details under [Install](#install).
3. Open the extension popup and switch each site on. No build step; reload the extension after pulling changes.

## Catalog

| Extension | What it does | Version |
| --- | --- | --- |
| [Audio Suite](packages/audio-normalizer) | Brings each enabled site to one target loudness through a local audio graph. | [manifest](packages/audio-normalizer/manifest.json) |
| [Slowed Reverb](packages/slowed-reverb) | Slows YouTube Music playback and adds plate reverb locally. | [manifest](packages/slowed-reverb/manifest.json) |
| [Presence Suite](packages/presence-suite) | Publishes YouTube Music and Crunchyroll playback as Discord rich presence through one native host and per-site switches. | [manifest](packages/presence-suite/manifest.json) |

Presence Suite is the only presence extension listed: both sites, one host,
two switches.

## Install

Open `chrome://extensions` (or the Edge/Brave equivalent), turn on Developer
mode, choose **Load unpacked**, and select `packages/<name>` in this checkout,
or the folder holding `manifest.json` in an unzipped release. There is no
build step. Reload the extension after replacing a release zip or after
pulling changes in a checkout.

Presence Suite also needs its native host registered once. From an unzipped
release, double-click `scripts/setup.cmd` in the folder: it runs the bundled
runtime offline, registers the host for Chrome, Edge and Brave for the current
user only, and prints the folder to load unpacked. From this checkout, run
`node packages/presence-suite/scripts/install-host.mjs` instead. Re-run the
installer after a host update or a release-zip replacement.

## Configure it

- **Audio Suite** — per site: Active switch, output trim, loudness target and
  limiter ceiling sliders, Reset, and Exclude site.
- **Slowed Reverb** — speed (0.60x to 1.30x), reverb (0 to 100 percent),
  per-song section repeat, lock pitch, wheel volume.
- **Presence Suite** — one switch per site in the popup; display settings and
  optional application IDs per source in Settings. See the
  [Presence Suite guide](packages/presence-suite/README.md).

## Requirements

- A Chromium browser: Chrome, Edge or Brave.
- Presence Suite: Windows 10 or 11, Discord desktop signed in and running,
  Chrome 120 or newer.
- Manual host install: Node 22 or newer. The release-zip installer carries its
  own runtime.
- Development only: Node 26 (see `.nvmrc`) and Bun.

## Development

```sh
bun install
bun run test
bun run lint
bun run typecheck
node scripts/verify-integration.mjs
```

Tests run in Node, never in a browser. The full gate is `bun run check`.

### Releasing

Releases are manual. `node scripts/release.mjs <package> <x.y.z> --release`
dispatches `.github/workflows/release.yml` for one product, waits for the run,
and verifies the result. Each product owns one fixed release tag named after
the product; a dispatch overwrites only that release's zip asset and moves
only that tag. A hand-pushed tag starts nothing.

### Retired

- [Crunchy Presence](packages/crunchy-presence/README.md) — superseded by
  Presence Suite.
- [YouTube Music Presence](packages/youtube-music-presence/README.md) —
  superseded by Presence Suite.

`ui-kit` and `native-core` are shared libraries, not extensions.

## Status

**Experimental** — pre-release; interfaces may change.

## Links

- [Issues](https://github.com/nathwn12/my-chromium-extensions/issues)
- [Releases](https://github.com/nathwn12/my-chromium-extensions/releases)
- [Troubleshooting](TROUBLESHOOTING.md)
- [MIT licence](LICENSE)
