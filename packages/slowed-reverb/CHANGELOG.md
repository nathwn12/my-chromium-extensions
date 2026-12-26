# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.19] - 2026-12-27

- Change: deduped duplicate slider commits and skipped hidden-tab volume polling.
- Change: single-querySelector media detection and hoisted worklet wetAlpha.
- Change: 75% fewer denormal flush scans; skip empty tombstone `tabs.query` on session writes.
- Change: DSP output checksum unchanged.

## [1.4.18] - 2026-12-24

- Removed code comments and redundant documentation. No behaviour change.

## [1.4.17] - 2026-12-22

- No runtime changes since 1.4.16. Reissued with the December 2026 batch; the shipped payload is byte-identical. Only the level-flatness test harness changed (worker-pool rendering, identical assertions), cutting suite time from 26.3s to 4.6s.

## [1.4.16] - 2026-12-13

- Fix: a committed A-B section now stays latched to the track that is actually playing: From, To, Now and Clear commits save under the player-reported song and keep looping on the playing element even when the page link or URL disagrees or carries no song id, and a latched commit survives an identity invalidation. A genuine new playing song still releases the latch, and a read already in flight still refuses edits until it answers.

## [1.4.15] - 2026-12-12

- Change: purge code comments across the package; no behavior change. License headers, tooling directives and compiler type annotations are retained.

## [1.4.14] - 2026-12-12

- Fix: cross-origin media without CORS approval is no longer captured and muted into silence; speed applies through the element and reverb is bypassed.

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

## [1.4.7] - 2026-12-08

- Fix: a wheel volume change at neutral settings keeps attached media unmuted instead of forcing mute.

## [1.4.6] - 2026-12-07

- Fix: the A–B range survives collapse and expand, and a real song change still clears it.

## [1.4.5] - 2026-12-07

- Fix: element swaps now keep the saved range only when the identity key still matches the committed song, and a transient blip on a pushed song keeps the range through the swap.

## [1.4.4] - 2026-12-06

- Fix: a player element swap during a transient unreadable-player identity no longer drops the armed A-B section, so the loop keeps running through idle and background transitions.

## [1.4.3] - 2026-12-05


## [1.4.2] - 2026-12-04

- Fix: a confirmed song identity no longer leaves the section panel suspended, so From/To edits, Now, Clear and Enter commit again instead of being silently ignored.

## [1.4.1] - 2026-12-03


## [1.4.0] - 2026-11-30

- Reverb at 0% no longer costs anything: the effect's tank stays idle instead of processing every sample, and raising the slider primes it from the music already playing, so the tail starts without a wind-up.

## [1.3.0] - 2026-11-28

- Playback speed now spans 0.60×–1.30× in 0.01× steps, with 1.00× as normal speed.

## [1.2.13] - 2026-11-28

- The popup now uses the shared ui-kit: a single accent pair with the kit's tokens and classes, the native `switch` control, and kit classes for the status pill, sliders and Reset button.

## [1.2.12] - 2026-11-25

- Local patch version for the staged Slowed Reverb fixes: failed popup saves keep a visible receipt, settings writes are serialized, retired listeners are dropped, and a pending UI edit no longer starts a loop settle while a source read is in flight.

## [1.2.11] - 2026-11-25

- Fix: a source signal inside the mute cooldown no longer leaves the stale tap in place. The dampener is reset so the media controller rebuilds the graph and closes the raw audible path during a next-song handoff.

## [1.2.10] - 2026-11-25

- Fix: a v-less Home push for a different song no longer seeks the outgoing element. The saved restore waits for a confirmed watch URL when an already-adopted controller cannot vouch for the new id, including after a watch-to-Home visit. Native repeat, Next/Previous and confirmed watch transitions are unchanged. stays checked. The saved range is shown from a display-only copy until the song is confirmed again, so the panel heals without a refresh and no display value can seek. dirty From or To box no longer claims a range the loop is not using. The in-progress edit stays in its box and commit-on-blur is unchanged.

## [1.2.9] - 2026-11-24

- Fix: a queued next id pushed before the current media ends is now held while an armed loop sits at its end boundary. The accelerated loop keeps its seek instead of losing the armed section and playing the next track early. A genuine end, source change, invalidation or stop releases the hold; Repeat-off and explicit Next/Previous still advance.

## [1.2.8]

- Fix: a deliberate From, Now, To or Clear commit is now a vouch for the song the URL names. When an unreadable identity read or an invalidation had dropped the visit, the commit re-adopts that song and saves the typed range under it. A stale read that was already in flight when the person pressed no longer undoes the commit: its later answer or timeout cannot clear the committed points or write. Nothing in the provenance chain is cleared or bypassed - a lost v-less identity is still not adopted, the 1 s read suspension still governs every other seek, and a recreated controller still cannot replay an invalidated id. unconfirmed URL candidate cannot drag a mid-stream element that provenance has not shown to hold that song; a fresh element at its top, or one the player has already vouched for, still seeks at once. Cross-song isolation and the same-id confirmation guards are unchanged. of three source swaps found the player id leading the element source by 160 to 224 ms with no stale different id; the numbers, method and the reason the gate was not relaxed are recorded in `docs/RESEARCH.md`.

## [1.2.7] - 2026-11-19

- Fix: an armed section now survives a playing song that reloads its source and answers the follow-up read with the same id. That answer used to be treated as stale, so the saved From/To was dropped and playback ran on to the end of the song instead of looping back to From at To. A same-id answer after a post-playback source change now confirms the visit only when a confirmed push named that id, the live URL and the answer's own href both carry the same `?v=`, and the reloaded element is still the one the controller tracks. A v-less URL, a href that moved, or a different element still invalidates, so a section can never seek into another song. The 1 s read suspension stays. on a watch page keeps its section. It still applies on YouTube Music Home, whose URL carries no `?v=` and cannot corroborate the player's answer. URL adopted a song before the player reported it, `beginSong` had already run and never ran again for that key, so the push left `confirmedKey` unset and a restore deferred for mid-stream media stayed deferred for the whole visit. A delivered id now confirms the visit it names without moving stored provenance or re-seeking a section that already restored; the push-first order is unchanged. A source swap that puts the element at its top used to arm the saved section before the 1 s read answered. The visit now stays pending until the push or read that answers the suspension arrives; an at-top load with no read in flight still restores straight away. On expiry the retry stops, as before, but the song stays eligible: a later confirming push, once the element has topped out, restores the saved section instead of playing the whole song with empty fields. timeout invalidated a visit, every later push of that id was discarded and no further read could be asked, so the section was gone for good. A provenance-complete push now re-adopts the visit under the same checks an in-time push faces. The timeout still leaves nothing cached, so a recreated controller cannot replay the invalidated id, and Home stays fail-closed. always written it to storage keyed by the song, and a reload has always restored it; the loss came after an identity read gave up. That dropped the in-memory points and repainted the fields empty, and a later Enter or blur on one of those empty fields re-adopted the id from the URL and wrote an empty entry, which removed the saved section. Only an explicit Clear (or undo) can erase a stored range now. An identity event, and a commit on the fields it emptied, leave the stored section alone. at its own From and still returns to From at To. Nothing here relaxes the fail-closed `?v=` checks or the 1 s read suspension.

## [1.2.6] - 2026-11-18

- Fix: a saved section no longer seeks into another song. The player's pushed id is now anchored to the href it was read in, so a push replayed after a navigation - or an id that outlived one - is stale and cannot arm a section on the new page. When the navigation leaves the pushed song its points are dropped and no seek follows. Adopting a saved section still turns Repeat on, as it always has. change, `yt-navigate-finish` or `yt-player-updated` asks the page hook what the player holds now (`SLRA_QUERY_SONG`, answered by `SLRA_SONG_STATE`); the answer is correlated against the push sequence and bounded at 1 second. A repeated id after a source change, a timeout, or a player that reads as nothing invalidates the visit instead of guessing. An unconfirmed identity never seeks a media element already past its first second, while a fresh element still restores instantly, so an ordinary track load is unchanged. readable" instead of picking one of them. before any controller existed, so the one hand-off was spent on a null and the refreshed page kept its own louder value; it is now handed over once per document, after the first sync creates the controller. own number: it cancels a restore that has not applied yet and is stored for the next document. An install, revive or poll push is only a reading of the page's value and no longer cancels the restore. The adopted value is shown in the readout whoever moved it. same media element reloads its source and the player answers with the same id - a benign refresh on YouTube Music Home, whose URL carries no `?v=` - the extension cannot tell that reload from a track swap, so it stops seeking until a different id arrives. Nothing is lost: the saved section is adopted again, with Repeat on, as soon as the player reports an id it can stand behind.

## [1.2.5] - 2026-11-18

- Fix: a saved section repeat now stays latched for the whole song. The loop used to be enforced only by the 100 ms backstop, which one transient loss of song identity or a hidden tab could tear down for the rest of the song, so a section that was still set stopped binding after its first pass. the media's own `timeupdate` and `seeked` events, so repeated passes, a pause, a manual seek and a `seeking`/`seeked` cycle all return to the section start. Repeat off or Clear still ends the loop. no longer jumps back to the page's own louder value. The restore is handed to the controller exactly once per document, on the first state that carries settings; a wheel step permanently disarms it, writes are coalesced to one per burst, and a pending write is flushed when the tab hides. YouTube Music's own slider is written by the wheel on every step and is never corrected behind it. instead of a pill that faded out, and it sits in the panel's own row so it cannot overlap the panel when open. is. The dry and wet paths are level-compensated against the measured reverb transfer and share a constant headroom, holding the matrix within 0.4 dB while full reverb stays under unity on a hot master.

## [1.2.4] - 2026-11-18

- A track change no longer becomes audible before the effect is applied. The next song starts with the slowed rate and pitch already in place instead of playing briefly at the page's own rate and correcting itself, which sounded like the effect re-aligning in real time. happens under a 5 ms fade instead of in the open.

## [1.2.3] - 2026-11-18

- Section repeat now saves itself: Now, Enter or blur on a valid range, and Clear all commit the saved section without a Save click. A commit that matches the saved range writes nothing, and an in-flight write for the same range is shared.

## [1.2.2] - 2026-11-14

- Fix: wheel volume over the player bar no longer moves the site volume the wrong way or stalls near 20. The wheel cache is player scale (0–100) and is seeded from the element only until the first applied page reply; afterwards it follows applied replies only, so the YTM element/player unit mismatch (element max ≈0.741) cannot re-seed it on every sync.

## [1.2.1] - 2026-11-12

- Fix: after a page-hook volume write, settle the graph and re-assert the mute. YouTube's player API unmutes the element and fires no `volumechange`, which could leave the old gain and the native element playing together — heard as louder at low slider values.

## [1.2.0] - 2026-11-12

- Wheel volume over the player bar and the watch-page player panel, snapped to YouTube Music's 5% slider grid and mirrored into the real slider and tooltip; no HUD, the site's own control is the feedback.

## [1.1.0] - 2026-11-10

- Repair lane: page-message origin+token hardening, mute-budget fail-open to dry bypass with honest status, corrupt-setting fallback to defaults, storage-failure eligible fallback, rehydrate flag only after success, idle context suspend/resume, worklet dry fast-path with hoisted invariants, safety-poll pagehide/teardown clear, and visibility/playing watchdog gating.

## [1.0.3] - 2026-11-03

- Track-switch doubling: rebuild confirms the element mute before any gain rises (pre-mute ramp deleted), no-audio-track paths hard-zero `masterGain` before unmuting while the old tap is still connected, and a generation counter bumped on teardown/stale transitions lets stale async resumes and retries die instead of writing mute/gain. Invariant: `audible(controller) === (attached && !sourceStale)`.

## [1.0.2] - 2026-10-02

- Pitch-safe YouTube slowdown from 0.7x to 1.3x without pitch distortion.
