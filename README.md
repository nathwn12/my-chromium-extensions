<h1 align="center">my-chromium-extensions</h1>
<p align="center"><strong>Five Chromium extensions for loudness levelling, slowed reverb, and Discord presence in Crunchyroll and YouTube Music.</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-chrome%20brave-blue" alt="platform">
  <img src="https://img.shields.io/badge/extensions-5-brightgreen" alt="5 extensions">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT">
</p>

## Why

Five Chromium extensions, loaded unpacked from the repository for development, or from a release zip. Nothing is published to a store. The two audio extensions work through a local audio graph on the pages you choose. The presence extensions reach Discord through a local native messaging host, so no browser-to-cloud bridge is involved. There is no build step for the extensions themselves.

## Install

```sh
git clone https://github.com/nathwn12/my-chromium-extensions.git
cd my-chromium-extensions
```

There are two ways to load an extension:

- **Development** — open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and select `packages/<name>` in this checkout. The folder holding `manifest.json` is the extension; there is no build step.
- **Release** — download the zip from [Releases](https://github.com/nathwn12/my-chromium-extensions/releases), unzip it anywhere, then **Load unpacked** the folder containing `manifest.json` the same way.

Reload the extension in `chrome://extensions` after pulling changes or replacing a release zip.

The presence extensions also need a native messaging host, registered once. From an unzipped release folder run `node scripts/install-host.mjs`; from this repository run `node packages/<pkg>/scripts/install-host.mjs`, where `<pkg>` is `presence-suite` for the current extension, or `crunchy-presence` and `youtube-music-presence` for the two legacy ones.

## Use it

| Extension | What it does | Version |
| --- | --- | --- |
| [<img src="packages/audio-normalizer/icons/icon24.png" width="16" height="16" alt=""> Audio Normalizer](packages/audio-normalizer) | Brings every site you switch on to one target loudness through a local audio graph. | [manifest](packages/audio-normalizer/manifest.json) |
| [<img src="packages/slowed-reverb/icons/icon24.png" width="16" height="16" alt=""> Slowed Reverb](packages/slowed-reverb) | Slows YouTube Music playback and adds plate reverb in a local audio graph. | [manifest](packages/slowed-reverb/manifest.json) |
| [<img src="packages/crunchy-presence/icons/icon24.png" width="16" height="16" alt=""> Crunchy Presence](packages/crunchy-presence) | Legacy single-site extension; Presence Suite replaces it. | [manifest](packages/crunchy-presence/manifest.json) |
| [<img src="packages/youtube-music-presence/icons/icon24.png" width="16" height="16" alt=""> YouTube Music Presence](packages/youtube-music-presence) | Legacy single-site extension reporting YouTube Music only; Presence Suite replaces it. | [manifest](packages/youtube-music-presence/manifest.json) |
| [<img src="packages/presence-suite/icons/icon24.png" width="16" height="16" alt=""> Presence Suite](packages/presence-suite) | Publishes YouTube Music and Crunchyroll as Discord rich presence through one native host and per-site switches. | [manifest](packages/presence-suite/manifest.json) |

Presence Suite is the current presence extension: both sites, one host, two switches. The two single-site packages stay in the tree for installs made before it existed.

Then, per extension:

- **Audio Normalizer** — open a page that plays audio, click the icon and switch Active on for that site.
- **Slowed Reverb** — start a track on YouTube Music, then click the icon.
- **Crunchy Presence** — with Discord desktop running, open an episode; the popup shows bridge status.
- **YouTube Music Presence** — with Discord desktop running, open YouTube Music and turn presence on with the popup switch. The choice persists across refreshes and Discord reconnects.
- **Presence Suite (YouTube Music)** — with Discord desktop running, open YouTube Music; both sources start on, and the popup has one switch per site. See the [Presence Suite guide](packages/presence-suite/README.md).
- **Presence Suite (Crunchyroll)** — open an episode on Crunchyroll; the same popup lists the Watching side. Settings, timing and the full contract are in the [Presence Suite guide](packages/presence-suite/README.md).

## Configure it

- **Audio Normalizer** — one gain slider (-12 to +12 dB), a Reset button that zeroes the gain for the site and leaves the switch on, plus a per-site exclude button; the setting is per site.
- **Slowed Reverb** — speed runs 0.60x to 1.30x, the range set by the speed slider's `min` and `max` in [popup.html](packages/slowed-reverb/popup.html); [shared.js](packages/slowed-reverb/shared.js) rejects anything outside it. Reverb runs 0 to 100 percent.
- **Native hosts** — `install-host.mjs` writes the registration for one presence extension. `--check` verifies it without writing. Re-run the installer after a host update.
- **Wiring check** — `node scripts/verify-integration.mjs` reads the tree and installs nothing.

## Requirements

- A Chromium browser: Chrome, Edge or Brave.
- Node 26, the version in `.nvmrc` and the root `engines` field, to run the host installers, the native hosts and the tests.
- Windows 10 or 11 for the presence extensions: their hosts write registry entries and talk to Discord's local named pipe.
- Discord desktop, signed in and running, for the presence extensions only.
- Chrome 120 or newer for the presence extensions; each pins `minimum_chrome_version`. The two audio extensions declare no minimum.

## Development

```sh
bun install
bun run test
bun run test:installer
node scripts/verify-integration.mjs
bun run lint
bun run typecheck
```

Tests run in Node on `node --test`, never in a browser. The installer test uses a temporary local-app-data root and never writes the live profile. `verify-integration.mjs` reads the tree and installs nothing.

```
my-chromium-extensions/
├── packages/    five extensions, each with tests and docs
├── scripts/     wiring check, docs gate and dev tools; host installers live under packages/*/scripts/
├── tools/       cost audit
└── .github/     ci, release, supply-chain
```

### Releasing

```sh
node scripts/release.mjs <package> [<package>...] <major|minor|patch|x.y.z> [--commit] [--dry-run]
node scripts/release.mjs <package> <x.y.z> --release
```

One command bumps every version source for one or more packages — `manifest.json`, `package.json`, `bun.lock` and the top released CHANGELOG heading. `--dry-run` prints the plan and writes nothing; an explicit version applies to one package and must come last. Local bumps and commits never push a tag. `node scripts/release.mjs <package> <x.y.z> --release` is the only publishing path: it dispatches the workflow, waits for the run and verifies the result. Each product publishes under its own concurrency group. A version disagreement between those four sources fails `node scripts/check-versions.mjs` in CI and in the release workflow before the zip is built.

`workflow_dispatch` is the only entry point; a hand-pushed tag starts nothing. `release.yml` creates the versioned tag at a verified main SHA with a green root-gate, publishes the release, reads it back and moves the stable `<package>` pointer last, refusing a backwards move. Bare version tags from the single-extension era stay as history. Download the zip asset from the release, unzip it anywhere and install the folder containing `manifest.json` as an unpacked extension — there is no store install.

## Status

**Experimental** - pre-release; interfaces may change.

## Links

- [Troubleshooting](TROUBLESHOOTING.md)
- [Issues](https://github.com/nathwn12/my-chromium-extensions/issues)
- [Releases](https://github.com/nathwn12/my-chromium-extensions/releases)
- [MIT](LICENSE)

<p align="center"><sub>Built by nathwn12</sub></p>
