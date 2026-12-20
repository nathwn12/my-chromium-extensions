<p align="center">
  <img src="icons/icon128.png" width="128" height="128" alt="Audio Suite icon" />
</p>
<h1 align="center">Audio Suite</h1>
<p align="center"><strong>Keep every site at one comfortable loudness in Chrome and Brave.</strong></p>

## Install

Load `packages/audio-normalizer` unpacked in `chrome://extensions` with Developer mode on, or load the `manifest.json` folder from an unzipped release. The shared walkthrough, including the native-host step used by the presence extensions, is in the [root install guide](../../README.md#install). There is no build step: the checked-out folder is the extension.

For a repeatable copy, use a tagged release from [Releases](https://github.com/nathwn12/my-chromium-extensions/releases) rather than pinning a commit. The permissions this build requests are declared in [manifest.json](manifest.json).

### Requirements

Chrome or Brave on desktop (Chromium with Manifest V3 support); Firefox is not supported. You need access to Developer mode, and Git only if you clone the repo. The development toolchain is documented once in the [root requirements](../../README.md#requirements); this package declares no engine range of its own.

## Use

Open a page that plays audio, click the extension icon and switch **Active** on for that site. The popup names the current site, and the setting is saved per site (each hostname opts in separately), so it holds across tabs. Drag the three sliders — output trim (-12 to +12 dB), loudness target (-23 to -11 LUFS) and limiter ceiling (-6 to -0.5 dB) — to set an immediate output trim, a per-site loudness target and a sample-peak ceiling for this site; click **Reset** to zero the trim and restore the -16 LUFS / -1.0 dB defaults (the switch stays on), or click **Exclude site** to stop normalizing this site.

## What you get

- One **Active** switch per site, remembered across tabs.
- Human-comfort loudness: within-program levelling (dead-band AGC — no adaptation inside ±2.5 LU of the program, engagement outside it) plus slow normalisation toward a per-site loudness target (default **-16 LUFS**, movable -23 to -11 LUFS), driven by gated integrated loudness per ITU-R BS.1770-4 / EBU R128 and measured from the levelled signal.
- Three per-site sliders (output trim -12 to +12 dB, loudness target -23 to -11 LUFS, limiter ceiling -6 to -0.5 dB) with a Reset button that zeroes the trim and restores the -16 LUFS / -1.0 dB defaults and leaves the switch on, plus a per-site exclude button; the trim is an immediate output trim, separate from the target.
- Fully local processing: your audio never leaves the browser.
- A limiter applies a sample-peak limiter ceiling (default -1.0 dB, movable -6 to -0.5 dB); intersample (true) peaks can exceed the ceiling — no true-peak guarantee. Checked offline against ffmpeg's true-peak meter across a fixture set and an adversarial sweep; not verified in a browser.
- Startup: while an element attaches, it stays silent until its audio graph is routed (a 1.5-second fallback restores it if routing never completes), and the session pre-warms before your first playback. A loud cold start is attenuated toward the target from a ~50 ms probe (fast ~0.08 s slew): this one reads -5.94 dB at 0.5 s (time to -5.90 dB 0.376 s), -5.97 dB by 1.0 s, and settles at -6.00 dB — measured offline in the loudness harness, not verified in a browser.
- Quiet-passage lift and level-step recovery are fixed: the dialogue fixture's quiet section rises +18.04 dB, its loud:quiet spread shrinks 20.30 dB (26.02 → 5.72), its tail settles at -16.20 LUFS, and the 60 s-quiet/30 s-loud step lands at -16.70 LUFS (delta -0.70, tolerance ±1.0) — measured offline in the loudness harness (qa/loudness-verify.cjs, release gate), not verified in a browser.
- Feed scroll without jumpscares: a new video in a scroll feed starts at the previous video's settled gain and is re-levelled from a fresh 50 ms probe, so a louder next video is cut within ~250 ms (within 1.5 dB of its own settled gain; same-loudness moves <= 0.5 dB; quiet next videos are never boosted) — measured offline, not verified in a browser.

## What changed in 5.9.0

Measured against 5.8.0, this release removes background work without changing the levelling:

- A 5,000 ms URL poll that ran on every frame is gone (0 timers). A page that changes its URL is now followed the moment it changes, with a 2,000 ms safety compare for navigations the page hides from the normal hooks.
- Popup polling moved from 750 ms to 1,000 ms (80 → 60 messages a minute), and the popup now refreshes immediately when a setting changes.
- The worklet meter sent 3 messages per 0.5 s with no subscriber; it now sends 0.
- Gated rescans fell from 27 integrated + 27 levelled per 3 s to 3 + 3.
- Tests went from 190 to 207. DSP tests went from 0 to 6: the worklet's audio processing had no test before.

In user terms: updating the extension refreshes open tabs; a device, Bluetooth or AirPlay interruption recovers and explains itself instead of showing Active while silent; a setting made just before a worker restart survives; and moving between a floating video and the feed no longer loses the learned level.

## Checks

From this package directory:

```sh
bun run test
```

The root gate also runs `bun run typecheck` for this package.

## Links

- Source: https://github.com/nathwn12/my-chromium-extensions/tree/main/packages/audio-normalizer
- Privacy policy: [PRIVACY_POLICY.md](PRIVACY_POLICY.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)
- License: [LICENSE](LICENSE) (MIT)

<!-- readme-stub:start -->
<!-- Generated by scripts/readme-stub.mjs; hand-written content belongs outside these markers. -->

## Audio Suite

Keep every site at one comfortable loudness in Chrome and Brave.

Package: `audio-normalizer`

### Commands

```sh
bun run test
bun run typecheck
```

<!-- readme-stub:end -->
