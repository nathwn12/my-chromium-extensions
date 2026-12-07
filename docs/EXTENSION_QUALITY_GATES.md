# Extension quality gates

All gates pass on the real artifact via real-tab check; stub proof fails.
Verified means on record.
Audio: no sound or autoplay; headed browser needs approval.

## Compatibility (strictest first)

- Check: worker restore.
  - Threshold: matches storage. Verified.
  - Failure caught: state loss.
- Check: offscreen documents.
  - Threshold: 0-1. Verified.
  - Failure caught: leak.
- Check: AUDIO_PLAYBACK at 30s and stop.
  - Threshold: survives 30s; closes <=30s. Verified.
  - Failure caught: hung capture.
- Check: re-hook after retire().
  - Threshold: <=1s; no duplicate listeners. Verified.
  - Failure caught: double binding.
- Check: tab capture and gesture.
  - Threshold: tabCapture plus gesture. Verified.
  - Failure caught: silent failure.
- Check: YTM re-hook timing.
  - Threshold: none published. Unverified.
  - Failure caught: unsupported claim.

## Usability (strictest first)

- Check: playback volume.
  - Threshold: exact. Verified.
  - Failure caught: drift.
- Check: rate and pitch aliases.
  - Threshold: 0.60/1.00/1.30; aliases false. Verified.
  - Failure caught: pitch shift.
- Check: timestamp units.
  - Threshold: integer seconds. Verified.
  - Failure caught: fractional or ms.
- Check: |at - sampleAt|.
  - Threshold: <=5s, else fallback. Verified.
  - Failure caught: stale anchor.
- Check: button target paths.
  - Threshold: btn1 /watch?v= 11-char; btn2 /browse/MPRE* or /channel/*. Verified.
  - Failure caught: wrong destination.
- Check: string length limits.
  - Threshold: URL<=512; label<=32; details/state 2-128. Verified.
  - Failure caught: truncation.

## Performance (strictest first)

- Check: longtasks over 20s.
  - Threshold: zero >=50ms; sum <50ms. Verified.
  - Failure caught: stall.
- Check: worklet process() allocs and scans.
  - Threshold: zero. Verified.
  - Failure caught: GC churn.
- Check: process() input index.
  - Threshold: inputs[0][0].length only. Verified.
  - Failure caught: wrong channel.
- Check: observers and timers.
  - Threshold: <=1 MutationObserver; <=1 safety-poll; zero timers. Verified.
  - Failure caught: leak.
