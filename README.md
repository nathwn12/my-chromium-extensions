# my-chromium-extensions

Three unpacked Chromium extensions for Chrome, Edge and Brave: per-site loudness normalisation, slowed reverb for YouTube Music, and Discord rich presence for YouTube Music and Crunchyroll.

| Extension | What it does | Manifest |
| --- | --- | --- |
| [Audio Suite](packages/audio-normalizer) | Brings each enabled site to one target loudness through a local audio graph. | [manifest.json](packages/audio-normalizer/manifest.json) |
| [Slowed Reverb](packages/slowed-reverb) | Slows YouTube Music playback and adds plate reverb locally. | [manifest.json](packages/slowed-reverb/manifest.json) |
| [Presence Suite](packages/presence-suite) | Publishes YouTube Music and Crunchyroll playback as Discord rich presence through one native host and per-site switches. | [manifest.json](packages/presence-suite/manifest.json) |

Presence Suite is the only presence extension listed: both sites, one host, two switches. Nothing here is published to a store; load an extension unpacked from this checkout or from a release zip.

## Quickstart

Check a fresh checkout in two commands (timing in the first output varies):

```sh
bun install
```

```text
175 packages installed [2.65s]
```

```sh
bun run test:versions
```

```text
version check: OK (5 packages)
```

To use an extension in your browser, follow [Install](#install) below. There is no build step.

## Install

1. Open `chrome://extensions` (or the Edge or Brave equivalent) and turn on Developer mode.
2. Choose **Load unpacked** and select `packages/<name>` in this checkout, or the folder holding `manifest.json` in an unzipped release.
3. Reload the extension after replacing a release zip or pulling changes in a checkout.

Presence Suite also needs its native host registered once. From an unzipped release, double-click `scripts/setup.cmd` in the folder: it runs the bundled runtime offline, registers the host for Chrome, Edge and Brave for the current user only, and prints the folder to load unpacked. From this checkout, run `node packages/presence-suite/scripts/install-host.mjs` instead. Re-run the installer after a host update or a release-zip replacement.

## Example

Open a page that plays audio, click the Audio Suite icon, and switch **Active** on for that site. Settings are per site and hold across tabs, so the trim, loudness target and limiter ceiling you set there apply to that site only. See the [Audio Suite guide](packages/audio-normalizer/README.md), the [Slowed Reverb guide](packages/slowed-reverb/README.md) and the [Presence Suite guide](packages/presence-suite/README.md) for each extension's controls.

## Configure it

- **Audio Suite** — per site: Active switch, output trim, loudness target and limiter ceiling sliders, Reset, and Exclude site.
- **Slowed Reverb** — speed (0.60x to 1.30x), reverb (0 to 100 percent), per-song section repeat, lock pitch, wheel volume.
- **Presence Suite** — one switch per site in the popup; display settings and optional application IDs per source in Settings. See the [Presence Suite guide](packages/presence-suite/README.md).

## Layout and guarantees

Each extension lives in `packages/<name>` with its `manifest.json` as the home for its version and permissions. `ui-kit` and `native-core` are shared libraries, not extensions, and `scripts/` holds the checks, preview and release tooling.

Everything listed here runs locally. There is no account, telemetry or browser-to-cloud bridge: Audio Suite processing never leaves the browser, Slowed Reverb audio stays on the machine, and Presence Suite traffic stays on the declared local messaging path and uploads nothing.

## Requirements

- A Chromium browser: Chrome, Edge or Brave.
- Presence Suite: Windows 10 or 11, Discord desktop signed in and running, Chrome 120 or newer.
- Manual host install: Node 22 or newer. The release-zip installer carries its own runtime.
- Development only: Node 26 (see `.nvmrc`) and Bun.

## Development

```sh
bun run test
bun run lint
bun run typecheck
node scripts/verify-integration.mjs
```

Tests run in Node, never in a browser. The full gate is `bun run check`, and `bun run docs:lint` checks the documentation.

<details>
<summary>Releasing and retired packages</summary>

Releases are manual. `node scripts/release.mjs <package> <x.y.z> --release` dispatches `.github/workflows/release.yml` for one product, waits for the run, and verifies the result. Each product owns one fixed release tag named after the product; a dispatch overwrites only that release's zip asset and moves only that tag. A hand-pushed tag starts nothing.

Retired:

- [Crunchy Presence](packages/crunchy-presence/README.md) — superseded by Presence Suite.
- [YouTube Music Presence](packages/youtube-music-presence/README.md) — superseded by Presence Suite.

</details>

## Status

**Experimental** — pre-release; interfaces may change.

## Links

- [Issues](https://github.com/nathwn12/my-chromium-extensions/issues)
- [Releases](https://github.com/nathwn12/my-chromium-extensions/releases)
- [Troubleshooting](TROUBLESHOOTING.md)
- [MIT licence](LICENSE)
