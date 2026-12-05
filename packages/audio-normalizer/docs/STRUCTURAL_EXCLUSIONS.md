# Structural exclusions (out of scope)

Two classes of sound-bearing page cannot be reached by this MV3 extension's
injection and patching model. Both are **out of scope**; no code in this package
attempts them, and no test claims them.

- **DRM / EME media.** Encrypted media rendered through the browser's EME/CDM
  path is not exposed to content-script or page-world `AudioContext` /
  `HTMLMediaElement` patches. Decrypted samples never reach the hooks this
  extension installs.
- **WebRTC / `srcObject` streams.** Media delivered as a `MediaStream` assigned
  to `srcObject` does not pass through the `HTMLMediaElement` capture path the
  hook patches. No gain or loudness processing is applied to these streams.

These are structural platform limits, not defects in the injection paths. No
per-site enumeration, site count, coverage percentage, or audible outcome is
claimed here. All other verification in this package is static or offline; see
`AGENTS.md` for the permanent audio-safety policy.