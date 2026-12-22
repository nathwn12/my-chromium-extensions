# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.17] - 2026-12-22

- No runtime changes since 1.4.16. Reissued with the December 2026 batch; the shipped payload is byte-identical. Only the level-flatness test harness changed (worker-pool rendering, identical assertions), cutting suite time from 26.3s to 4.6s.

## [1.4.16] - 2026-12-13

- Fix: a committed A-B section now stays latched to the track that is actually playing: From, To, Now and Clear commits save under the player-reported song and keep looping on the playing element even when the page link or URL disagrees or carries no song id, and a latched commit survives an identity invalidation. A genuine new playing song still releases the latch, and a read already in flight still refuses edits until it answers.

## [1.4.15] - 2026-12-12

- Change: purge code comments across the package; no behavior change. License headers, tooling directives and compiler type annotations are retained.


## [1.4.14] - 2026-12-12

- Fix: cross-origin media without CORS approval is no longer captured and muted into silence; speed applies through the element and reverb is bypassed.
- Fix: a muted capture track (origin-dirty or protected media) no longer mutes the original into silence; the graph detaches, the element stays audible with the element rate, and an unmute or source change reattaches with listeners and tracks cleaned up.
- Fix: a silent same-origin return recovers terminal fallback at the safety poll; processor-failure fallback stays terminal.
- Fix: repeated same-source play events no longer re-probe a throwing captureStream (20 calls over 10 plays became 0); genuine source change, unmute and budget exhaustion still re-arm.

## [1.4.13] - 2026-12-09

- Serialize per-tab state through a FIFO queue; popup recovers from stale state by bounded polling.

## [1.4.12] - 2026-12-08

- The settings page now loads its own sheet and uses the lava-pink accent instead of the kit default.

## [1.4.11] - 2026-12-08

- Adopt the lava-pink icon family: a decaying waveform mark, one shared icon generator and matching popup glyph.

## [1.4.10] - 2026-12-08

- Adopt the console signature in the popup and settings page: one green accent, kit classes, labelled rate and reverb volume, and the About card. Diagnostics stay on the settings page.

## [1.4.9] - 2026-12-08

- Add an off-by-default Debug mode on a dedicated settings page; it records a 500-entry diagnostics ring and copies the last 200 lines. The popup opens it with a settings cog.

## [1.4.8] - 2026-12-08

- Fix: teardown waits for the real 8 ms gain ramp plus a margin before it releases the route.
- Fix: a cached first paint removes the `Starting` flash.

## [1.4.7] - 2026-12-08

- Fix: a wheel volume change at neutral settings keeps attached media unmuted instead of forcing mute.
- Fix: a navigation no longer leaves the controller detached from the visible player.

## [1.4.6] - 2026-12-07

- Fix: the A–B range survives collapse and expand, and a real song change still clears it.

## [1.4.5] - 2026-12-07

- Fix: element swaps now keep the saved range only when the identity key still matches the committed song, and a transient blip on a pushed song keeps the range through the swap.
- Fix: a different watch URL no longer inherits the previous song's range after an element swap.
- Fix: the action provider picks a visible tracked media element before attached or connected ones, with a DOM query fallback.
- Fix: mute, stale-source and tap paths ramp the master gain to zero instead of hard-zeroing it, with a 5 ms ramp during tap capture.
- Fix: the worklet clears its tank after an 8 ms wet fade on reset, and buffer allocation is separated from reset state.
- Fix: a pending SET reply suppresses volume poll posts, and wheel steps keep the local value when a stale applied reply arrives.
- Fix: import-time rehydrate runs without the session flag, and the fallback injection installs player-actions.js before content-script.js.
- The A–B boundary hold margin is now 0.6 s.

## [1.4.4] - 2026-12-06

- Fix: a player element swap during a transient unreadable-player identity no longer drops the armed A-B section, so the loop keeps running through idle and background transitions.

## [1.4.3] - 2026-12-05

## [1.4.2] - 2026-12-04

- Fix: a confirmed song identity no longer leaves the section panel suspended, so From/To edits, Now, Clear and Enter commit again instead of being silently ignored.

## [1.4.1] - 2026-12-03

## [1.4.0] - 2026-11-30

- Reverb at 0% no longer costs anything: the effect's tank stays idle instead of processing every sample, and raising the slider primes it from the music already playing, so the tail starts without a wind-up.
- Song identity follows the visible player, so a miniplayer/Picture-in-Picture or a redesigned player keeps saved A–B sections instead of losing them.
- Repeated song signals in one navigation are delivered once, cutting panel repaints and duplicate section restores.
- Rapid external speed changes are coalesced, so the extension no longer fights YouTube Music's own rate resets on every event.
- Audio-only playback is recognised, and protected (DRM) media is left untouched: no capture, no mute.
- The in-player Section panel now inherits the shared kit colours and radii instead of a separate hard-coded palette.

## [1.3.0] - 2026-11-28

- Playback speed now spans 0.60×–1.30× in 0.01× steps, with 1.00× as normal speed.
- The reverb wet send scales across the whole intensity slider, and the dry signal stays audible at 100% intensity.
- An armed A–B section loop keeps looping while the tab is hidden.
- Saved A–B sections now hold up to 1000 entries with no time-based expiry.
- An optional Lock Pitch toggle in the in-player Section panel keeps the original pitch at non-neutral speeds; it is off by default.

## [1.2.13] - 2026-11-28

- The popup now uses the shared ui-kit: a single accent pair with the kit's tokens and classes, the native `switch` control, and kit classes for the status pill, sliders and Reset button.
- The original icon set is back at all five shipped sizes.

## [1.2.12] - 2026-11-25

- Local patch version for the staged Slowed Reverb fixes: failed popup saves keep a visible receipt, settings writes are serialized, retired listeners are dropped, and a pending UI edit no longer starts a loop settle while a source read is in flight.

## [1.2.11] - 2026-11-25

- Fix: a source signal inside the mute cooldown no longer leaves the stale tap in place. The dampener is reset so the media controller rebuilds the graph and closes the raw audible path during a next-song handoff.

## [1.2.10] - 2026-11-25

- Fix: a v-less Home push for a different song no longer seeks the outgoing element. The saved
  restore waits for a confirmed watch URL when an already-adopted controller cannot vouch for the
  new id, including after a watch-to-Home visit. Native repeat, Next/Previous and confirmed watch
  transitions are unchanged.
- Fix: a dropped identity or a replaced media element no longer blanks From and To while Repeat
  stays checked. The saved range is shown from a display-only copy until the song is confirmed
  again, so the panel heals without a refresh and no display value can seek.
- Fix: the status line reports the committed armed range while a field is being edited, so a
  dirty From or To box no longer claims a range the loop is not using. The in-progress edit stays
  in its box and commit-on-blur is unchanged.

## [1.2.9] - 2026-11-24

- Fix: a queued next id pushed before the current media ends is now held while an armed loop sits at its end boundary. The accelerated loop keeps its seek instead of losing the armed section and playing the next track early. A genuine end, source change, invalidation or stop releases the hold; Repeat-off and explicit Next/Previous still advance.

## [1.2.8]

- Fix: a deliberate From, Now, To or Clear commit is now a vouch for the song the
  URL names. When an unreadable identity read or an invalidation had dropped the
  visit, the commit re-adopts that song and saves the typed range under it. A
  stale read that was already in flight when the person pressed no longer undoes
  the commit: its later answer or timeout cannot clear the committed points or
  write. Nothing in the provenance chain is cleared or bypassed - a lost v-less
  identity is still not adopted, the 1 s read suspension still governs every
  other seek, and a recreated controller still cannot replay an invalidated id.
- The commit's seek is bounded to the URL's song. A song adopted earlier as an
  unconfirmed URL candidate cannot drag a mid-stream element that provenance has
  not shown to hold that song; a fresh element at its top, or one the player has
  already vouched for, still seeks at once. Cross-song isolation and the same-id
  confirmation guards are unchanged.
- The YouTube Music Home limit is unchanged and fail-closed. A live measurement
  of three source swaps found the player id leading the element source by 160 to
  224 ms with no stale different id; the numbers, method and the reason the gate
  was not relaxed are recorded in `docs/RESEARCH.md`.

## [1.2.7] - 2026-11-19

- Fix: an armed section now survives a playing song that reloads its source and
  answers the follow-up read with the same id. That answer used to be treated as
  stale, so the saved From/To was dropped and playback ran on to the end of the
  song instead of looping back to From at To. A same-id answer after a
  post-playback source change now confirms the visit only when a confirmed push
  named that id, the live URL and the answer's own href both carry the same
  `?v=`, and the reloaded element is still the one the controller tracks. A
  v-less URL, a href that moved, or a different element still invalidates, so a
  section can never seek into another song. The 1 s read suspension stays.
- The 1.2.6 known limit is retired where the URL names the song: a benign reload
  on a watch page keeps its section. It still applies on YouTube Music Home,
  whose URL carries no `?v=` and cannot corroborate the player's answer.

- Fix: a push for the song the URL already named now vouches for it. When the
  URL adopted a song before the player reported it, `beginSong` had already run
  and never ran again for that key, so the push left `confirmedKey` unset and a
  restore deferred for mid-stream media stayed deferred for the whole visit. A
  delivered id now confirms the visit it names without moving stored provenance
  or re-seeking a section that already restored; the push-first order is
  unchanged.

- Fix: a deferred restore no longer seeks while an identity read is in flight.
  A source swap that puts the element at its top used to arm the saved section
  before the 1 s read answered. The visit now stays pending until the push or
  read that answers the suspension arrives; an at-top load with no read in
  flight still restores straight away.

- Fix: the 3 s restore window no longer consumes the visit it could not restore.
  On expiry the retry stops, as before, but the song stays eligible: a later
  confirming push, once the element has topped out, restores the saved section
  instead of playing the whole song with empty fields.

- Fix: one lost identity read no longer poisons the same-song channel. After a
  timeout invalidated a visit, every later push of that id was discarded and
  no further read could be asked, so the section was gone for good. A
  provenance-complete push now re-adopts the visit under the same checks an
  in-time push faces. The timeout still leaves nothing cached, so a recreated
  controller cannot replay the invalidated id, and Home stays fail-closed.

- Fix: a From/To range now stays set across refreshes. Enter and Save have
  always written it to storage keyed by the song, and a reload has always
  restored it; the loss came after an identity read gave up. That dropped the
  in-memory points and repainted the fields empty, and a later Enter or blur on
  one of those empty fields re-adopted the id from the URL and wrote an empty
  entry, which removed the saved section. Only an explicit Clear (or undo) can
  erase a stored range now. An identity event, and a commit on the fields it
  emptied, leave the stored section alone.
- Three refresh cycles over one store were checked: the range comes back armed
  at its own From and still returns to From at To. Nothing here relaxes the
  fail-closed `?v=` checks or the 1 s read suspension.

## [1.2.6] - 2026-11-18

- Fix: a saved section no longer seeks into another song. The player's pushed id
  is now anchored to the href it was read in, so a push replayed after a
  navigation - or an id that outlived one - is stale and cannot arm a section on
  the new page. When the navigation leaves the pushed song its points are
  dropped and no seek follows. Adopting a saved section still turns Repeat on, as
  it always has.
- Nothing seeks until the player's own reading confirms the song. A media source
  change, `yt-navigate-finish` or `yt-player-updated` asks the page hook what the
  player holds now (`SLRA_QUERY_SONG`, answered by `SLRA_SONG_STATE`); the answer
  is correlated against the push sequence and bounded at 1 second. A repeated id
  after a source change, a timeout, or a player that reads as nothing invalidates
  the visit instead of guessing. An unconfirmed identity never seeks a media
  element already past its first second, while a fresh element still restores
  instantly, so an ordinary track load is unchanged.
- A player that reads as two `#movie_player` nodes mid-swap now answers "nothing
  readable" instead of picking one of them.
- Fix: the wheel volume survives a refresh. The stored volume used to be latched
  before any controller existed, so the one hand-off was spent on a null and the
  refreshed page kept its own louder value; it is now handed over once per
  document, after the first sync creates the controller.
- A trusted move of YouTube Music's own volume slider is treated as the user's
  own number: it cancels a restore that has not applied yet and is stored for the
  next document. An install, revive or poll push is only a reading of the page's
  value and no longer cancels the restore. The adopted value is shown in the
  readout whoever moved it.
- Known limit, accepted rather than hidden: after the song has played, when the
  same media element reloads its source and the player answers with the same id -
  a benign refresh on YouTube Music Home, whose URL carries no `?v=` - the
  extension cannot tell that reload from a track swap, so it stops seeking until
  a different id arrives. Nothing is lost: the saved section is adopted again,
  with Repeat on, as soon as the player reports an id it can stand behind.

## [1.2.5] - 2026-11-18

- Fix: a saved section repeat now stays latched for the whole song. The loop
  used to be enforced only by the 100 ms backstop, which one transient loss of
  song identity or a hidden tab could tear down for the rest of the song, so a
  section that was still set stopped binding after its first pass.
- The armed section keeps the backstop installed and the loop is also applied on
  the media's own `timeupdate` and `seeked` events, so repeated passes, a pause,
  a manual seek and a `seeking`/`seeked` cycle all return to the section start.
  Repeat off or Clear still ends the loop.
- Fix: the wheel volume is stored per site and restored on load, so a refresh
  no longer jumps back to the page's own louder value. The restore is handed to
  the controller exactly once per document, on the first state that carries
  settings; a wheel step permanently disarms it, writes are coalesced to one per
  burst, and a pending write is flushed when the tab hides. YouTube Music's own
  slider is written by the wheel on every step and is never corrected behind it.
- Fix: the volume percentage is a permanent readout beside the Repeat button
  instead of a pill that faded out, and it sits in the panel's own row so it
  cannot overlap the panel when open.
- Fix: moving the speed or reverb slider no longer changes how loud the output
  is. The dry and wet paths are level-compensated against the measured reverb
  transfer and share a constant headroom, holding the matrix within 0.4 dB while
  full reverb stays under unity on a hot master.

## [1.2.4] - 2026-11-18

- A track change no longer becomes audible before the effect is applied. The
  next song starts with the slowed rate and pitch already in place instead of
  playing briefly at the page's own rate and correcting itself, which sounded
  like the effect re-aligning in real time.
- When YouTube Music writes its own playback rate mid-track, the correction now
  happens under a 5 ms fade instead of in the open.
## [1.2.3] - 2026-11-18

- Section repeat now saves itself: Now, Enter or blur on a valid range, and Clear all commit the saved section without a Save click. A commit that matches the saved range writes nothing, and an in-flight write for the same range is shared.
- A one-step Restore glyph sits beside Clear and Save; it is disabled when there is nothing to restore, restores the previous bounds (or removes a newly saved section), and clears after use.
- Wheel volume shows a transient percentage above the player bar and fades after 900 ms; it is hidden from assistive tech because YouTube Music's own slider is the announcement.
- Fix: a wheel volume write no longer plays the element alongside the graph. The page hook restores the mute the content script owns in the same task as `setVolume`, so the graph ramps alone and the wheel sounds like the native slider.
- Local operator only: a gitignored `.dev/section-import.json` dropped into the unpacked extension is merged once at worker start, preserving every saved section, refusing a malformed entry or a merge past the 100-entry cap, and reporting a hidden count-and-digest receipt. No message, page or popup route reaches it.

## [1.2.2] - 2026-11-14

- Fix: wheel volume over the player bar no longer moves the site volume the wrong way or stalls near 20. The wheel cache is player scale (0–100) and is seeded from the element only until the first applied page reply; afterwards it follows applied replies only, so the YTM element/player unit mismatch (element max ≈0.741) cannot re-seed it on every sync.
- Fix: a native YTM slider drag or keyboard/media-key step is pushed from the page hook over the existing `SLRA_VOLUME_STATE` type (no new message type, no read-request surface) and adopted as the wheel base, so the next wheel notch starts from the real site volume; the push also re-settles the graph mute, since a native `setVolume` unmutes the element with no `volumechange`.
- Fix: the hook-absent fallback element write now scales through the measured YTM slope instead of linear `percent/100`, so it matches the painted slider value.

## [1.2.1] - 2026-11-12

- Fix: after a page-hook volume write, settle the graph and re-assert the mute. YouTube's player API unmutes the element and fires no `volumechange`, which could leave the old gain and the native element playing together — heard as louder at low slider values.

## [1.2.0] - 2026-11-12

- Wheel volume over the player bar and the watch-page player panel, snapped to YouTube Music's 5% slider grid and mirrored into the real slider and tooltip; no HUD, the site's own control is the feedback.
- Section repeat (A-B): From/To with Now capture, live loop, and per-song save/restore keyed by the player's own video id, so a section saved from Home playback survives a refresh; the saved list is cache-backed and kept in sync across tabs.
- Player-sourced identity, a volume-only page hook and a single mute writer: the page hook never touches `muted`, and volume writes cannot silence or double the page.

## [1.1.0] - 2026-11-10

- Repair lane: page-message origin+token hardening, mute-budget fail-open to dry bypass with honest status, corrupt-setting fallback to defaults, storage-failure eligible fallback, rehydrate flag only after success, idle context suspend/resume, worklet dry fast-path with hoisted invariants, safety-poll pagehide/teardown clear, and visibility/playing watchdog gating.
- DSP repair: hard clamp to [-1, 1] instead of the per-sample soft-clip (transfer now 0.0 dB below 1.0); equal-power wet/dry crossfade with full wet at 100% and <1 dB dip anywhere; sub-1e-20 tank flush kills denormals after 40 s silence with the audible tail intact; fractional preDelay reads plus a continuous per-sample LFO remove the 2048-sample click (1.13x of baseline); DC-blocker (~178 Hz), wet-beam (~4.87 kHz) and LFO rate (0.673 Hz) are now derived from the live sampleRate so all three hold at 44.1/48/96 kHz; the 353/3627 early-reflection taps move from the 4453-sample loop to the 4217-sample loop per Dattorro's figure (266/2974 move the other way, swapping which tank feeds the left/right early taps).

## [1.0.3] - 2026-11-03

### Fixed

- Track-switch doubling: rebuild confirms the element mute before any gain rises (pre-mute ramp deleted), no-audio-track paths hard-zero `masterGain` before unmuting while the old tap is still connected, and a generation counter bumped on teardown/stale transitions lets stale async resumes and retries die instead of writing mute/gain. Invariant: `audible(controller) === (attached && !sourceStale)`.
- Zero-overlap unmute: stale-window (`emptied`, `loadedmetadata`, `sourceStale` volume) and mute-budget refusal paths hard-zero `masterGain` (`cancelScheduledValues` + `setValueAtTime(0)`) before unmuting, and a disconnected swap pauses before restoring state, so the element and graph are never briefly audible together.
- Bypass restores the element audible (`media.muted = false` unconditionally on teardown); the extension's own mute is no longer recorded as the page's mute, so turning Active off never leaves autoplay-muted tracks silent.
- Contract mute no longer silences the graph: `volumeHandler` ramps on `sourceStale` only, never on `media.muted`, so the attach-time `muted = true` (element muted, graph plays) survives its own queued `volumechange` at `media.volume`.
- Swap fast path: the `MutationObserver` filters to `VIDEO`/`AUDIO` adds/removes (including subtree wrappers) and schedules the existing scan on the next microtask instead of a 50 ms debounce, coalesced so a DOM storm schedules at most one scan; a 5 s safety poll remains the backstop, and disconnected controllers are torn down (paused) before the replacement is tracked.

- Popup uses the card/pill shell (320px grid, header with native 32px icon plus `#status-pill`, one card holding both sliders, native checkbox toggle, footer Reset, `#status-text` detail line).
- Final repair: restore `tabs` permission for `tab.url`, stop the `captureStream` leak on attach failure, send live drags via `APPLY_LIVE_SETTINGS` with persist on `pointerup`/`change`, gate import-time rehydrate behind a session flag, and show waiting states with the amber `idle` pill.
- Popup toggle is now a 36x20 switch (track `var(--line)` off / `var(--accent)` on, 16px knob, 16px travel, `prefers-reduced-motion` disables the transition) with `role="switch"`, `:focus-visible` ring, and a dimmed `:disabled` state; the status pill is 20px tall and the header icon loads `icons/icon24.png` at native 24px.

### Fixed

- Track-change doubling on YouTube Music: the stale capture tap is dropped before the element unmutes, `volumechange` holds `masterGain` at 0 while the source is stale or the host player is muted, and the mute budget resets on rebuild; scoped to `music.youtube.com` only.
- Context race, mute-budget doubling, storage outage, dead worklet, leaked track, false status, stale tab-session override, popup write race, `tabs` permission, docs scope, and page-message hardening (see repair lane).

### Added

- Nothing yet.

## [1.0.2] - 2026-10-02

### Added

- Pitch-safe YouTube slowdown from 0.7x to 1.3x without pitch distortion.
- Local Dattorro plate reverb implemented as an AudioWorkletProcessor in `dattorro-worklet.js`, with adjustable intensity (0-100%).
- Primed reverb tank for instant wet output with no wind-up (primed t90 13ms vs cold 303ms), plus a rebuild guard and safe unmute ramp.
- Per-site speed, reverb intensity, and Active state persisted in `chrome.storage.local`, surviving restart and refresh with auto-apply on first play.
