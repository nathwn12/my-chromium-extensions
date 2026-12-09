<p align="center">
  <img src="icons/icon128.png" width="128" height="128" alt="Slowed Reverb icon" />
</p>
<h1 align="center">Slowed Reverb</h1>
<p align="center"><strong>Slow a YouTube Music track and wash it in plate reverb, right in your browser.</strong></p>

## Install

Load `packages/slowed-reverb` unpacked in `chrome://extensions` with Developer mode on, or load the `manifest.json` folder from an unzipped release. The shared walkthrough is in the [root install guide](../../README.md#install). There is no build step: the repo folder itself is the install source, and reloading the extension after a pull is all that is needed.

For a repeatable copy, use a tagged release from [Releases](https://github.com/nathwn12/my-chromium-extensions/releases) rather than pinning a commit. The permissions and the one supported site are declared in [manifest.json](manifest.json).

### Requirements

Chrome or Brave on desktop with Developer mode access, and `music.youtube.com` for playback. The development toolchain is documented once in the [root requirements](../../README.md#requirements); this package declares no engine range of its own.

## Use

Start a song on YouTube Music, then click the extension icon.

Drag the large slider to set speed from 0.60x to 1.30x. Those are the `min` and `max` of the speed slider in [popup.html](popup.html); [shared.js](shared.js) rejects values outside that range.

Drag the smaller slider to set reverb from 0 percent to 100 percent.

Switch Active off to hear the raw mix again without losing your settings.

Press the **Reset** button to return speed and reverb to 1.00x and 0 percent. Your wheel volume and Lock pitch choices are not reset.

Your per-site speed, reverb, and Active state persist across restart and apply again on first play.

### Section repeat

Open the **Repeat** panel on the player, type **From** and **To**, or press **Now** at the point you want. The range saves as soon as it is valid: Now, Enter, leaving the field, and Clear all save without a separate click. A saved range comes back armed on the next visit to that song.

The `↺` button restores the previous range for the current song, including after a mistaken Clear; it is disabled when there is nothing to restore.

The same panel carries a **Lock pitch** checkbox, created in [player-actions.js](player-actions.js); tick it when the pitch should stay put while the speed changes.

### Wheel volume

Scroll over the player bar or the player panel to move YouTube Music's own volume in 5 percent steps. A small percentage appears above the player while you scroll and fades after a moment.

### Saved sections backup

Use **Export sections** in the popup to download your saved From-To sections as JSON. Use **Import sections** to merge such a file back. An invalid file changes nothing.

## What you get

- You slow audio from 0.60x to 1.30x in 0.01 steps. Pitch follows speed by default, which is the slowed-genre character; tick **Lock pitch** in the Repeat panel when pitch should stay put.
- When the browser will not let the extension capture a track (for example DRM-protected media), speed still applies through the element itself and the track stays audible; reverb is bypassed for that track.
- You dial Dattorro plate reverb from 0 to 100 percent.
- You keep per-site memory: speed, reverb, and Active state persist.
- You repeat a saved From-To section per song, with one-step restore.
- You read a dark popup with a live tab-status indicator.
- You stay local: audio never leaves your machine, with no uploads and no accounts.

## What changed in 1.4.0

Measured against 1.3.0, the expensive work is gone and the sound is unchanged:

- At 0 percent reverb, 264,192 allpass calls per second of dry audio became 0, with the tail unchanged (t90 13.06 ms primed vs 172.70 ms cold).
- Per-sample string lookups fell from 310,016 per 0.5 s to 0, and the wet output is bit-identical (same checksum).
- DOM scans per mutation burst fell from 5 to 0; timer-tick calls per 100 ms from 10 to 1; gain dips on a speed change from 5 to 1.
- Tests: 447.

In user terms: the miniplayer and Picture-in-Picture now keep the song's identity and its saved sections; DRM-protected media is no longer muted or captured; and audio-only tracks bind correctly.

## Checks

From this package directory:

```sh
bun run test
bun run lint
```

## Links

- Repository: https://github.com/nathwn12/my-chromium-extensions/tree/main/packages/slowed-reverb
- Privacy policy: [PRIVACY_POLICY.md](PRIVACY_POLICY.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- License: MIT, see [LICENSE](LICENSE)
