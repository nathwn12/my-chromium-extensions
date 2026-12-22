# Changelog

Notable changes to this project. Dates are ISO 8601. This package is local-only and is not published to a registry.

## [Unreleased]

## [1.4.19] - 2026-12-22

- Settings hints: explains that Enabled mirrors the popup toggles and that a blank Application ID uses the built-in shared ID. Dead code pruned in the bridge status helper.

## [1.4.18] - 2026-12-12

- Fix: the native host now connects on the background hello instead of waiting for the first activity, so an idle bridge settles connected or waiting for Discord on hello alone instead of sitting at Waiting for Discord with Discord already running.
- Change: purge code comments across the package; no behavior change. License headers, tooling directives and compiler type annotations are retained.


## [1.4.17] - 2026-12-12

- Fix: a browse page whose only title is the site label (Home, Search) no longer reads as a track, so it cannot become a listening card while the user only browses.
- Fix: an SPA settle, a page-data event and a visibility flip no longer re-send a sample already published, so one track change costs one card instead of one per event.
- Fix: a read taken during an SPA handover, where the page URL already names the new video and the player bar still names the old song, never becomes the cached snapshot the poll re-uses, so the old title cannot be republished under the new video.
- Fix: a read whose title rests on the document title alone is never cached, so a bare page cannot let the poll stamp live timing onto the previous song's name after the real bar has published the new one.
- Fix: a page-data event that only fills the artist, album or cover art publishes once instead of being dropped as an unchanged sample.
- Fix: a paused scrub whose seeked event was swallowed reaches the card from the poll, without a full read per tick.
- Fix: a report whose delivery throws is no longer marked published, so the next tick retries it instead of losing the sample.
- Fix: a content script whose extension context was invalidated stops its poll instead of spending a read and a throw every second until the tab is reloaded.
- Fix: a timed card whose end is long past and whose source has gone quiet is dropped instead of being kept as presence the host refuses to replay.
- Tests: a slowed, inaudible 0.75x play keeps the card and its whole-track span, while an inaudible 1x tab still ages out and a paused slowed sample publishes nothing.
- Docs: the Timing section now matches the shipped pause behaviour for each clock mode.

## [1.4.16] - 2026-12-09

- Fix: a disabled source never republishes and its limiter bucket is cleared, while the other enabled source promotes at once.
- Fix: reports that arrive before hydration cannot overwrite stored anchors or send activity before the worker is ready.
- Fix: pending clears carry generations and transmit exactly one null clear, so a stale clear success cannot drop a newer pending clear.
- Fix: lastSent stamps at emit time and resets per connection, so replay and freshness use the true send time.
- Fix: the arRPC fallback waits for host confirmation and ignores late IPC acks, with watchdog and timer unable to double-flip the hello.
- Added Crunchyroll display controls for its clock and buttons, independent of the YouTube Music settings.
- Fix: stale or future status stamps no longer paint Connected in the popup or options.
- Docs: shipped defaults are corrected to the detailed clock with listen/watch and album/artist buttons off.

## [1.4.15] - 2026-12-08

- Fix: a live source with a fresh sample owns the card and its art, while a stale restored entry loses inside the five-second sample skew.
- The popup now shows each source's cover art from the published activity.

## [1.4.14] - 2026-12-08

- Adopt the shared icon family: a broadcast mark with a dot and two arcs, generated at every manifest size.

## [1.4.13] - 2026-12-08

- The popup and settings now use the shared console shell with one blurple accent, a signal mark and a footer caption.

## [1.4.12] - 2026-12-08

- The popup header now has a cogwheel settings button with the accessible name `Settings`, left of the product icon.

## [1.4.11] - 2026-12-08

- Added opt-in timing diagnostics: the options page toggles the log, shows a merged browser and host view, and copies it.

## [1.4.10] - 2026-12-08

- Shipped defaults now use the detailed clock and turn off the listen/watch and album/artist buttons.

## [1.4.9] - 2026-12-08

- Fix: a cached first paint removes the `Starting` flash.

## [1.4.8] - 2026-12-08

- Fix: the ad guard credits a changed total only with a small cached total, a moved playhead and a confirmed YouTube id.
- Fix: a legitimate short track keeps its credited total when the playhead passes it.

## [1.4.7] - 2026-12-06

- The release ZIP now has a root double-click Windows setup launcher that forwards arguments to the bundled setup script; packaged batch files are normalized to CRLF.
- Install writes each host file through a verified temporary name and removes any file that escapes the resolved local app-data folder.
- Uninstall validates every target before its first delete and returns one structured refusal for each junction target.
- The Windows launcher is now ASCII-only and resolves Node and the host script from its own folder, so a non-ASCII local app-data path or a moved unzip folder cannot break the host.
- The manual host installer accepts only the pinned release runtime and copies it to the stable presence-hosts location with a hash readback.
- Install and uninstall resolve real paths and refuse reparse points, so a junction cannot redirect a write or delete outside the local app-data folder.
- Uninstall now removes the unpacked extension folder as well as the host folder, refuses to remove folders without this suite's install-state marker, and keeps the shared presence-hosts runtime for the other products.

## [1.4.6] - 2026-12-06

- A steady YouTube Music play no longer clears after 30 minutes, or five minutes in a restored tab. Confirmed tab audio now proves liveness while the content script stays silent on a steady playhead; a paused or silent tab still clears after the idle window.
- The privacy policy lists the fields the WATCHING card actually sends and no longer claims a synopsis.

## [1.4.5] - 2026-12-04

- A YouTube Music layout swap no longer credits a changed total to the old song when the player-bar link goes stale. A mid-song read withholds its timer until a coherent near-zero playhead proves which clock owns the new total.

## [1.4.4] - 2026-12-04
- The release zip now bundles a Windows x64 Node runtime and a `scripts/setup.cmd` installer: double-click it to register the native host and copy the extension offline, with no Node install or admin rights.


## [1.4.3] - 2026-12-04

## [1.4.2] - 2026-12-03

## [1.4.1] - 2026-12-03

## [1.4.0] - 2026-11-30

- A saved application ID now takes effect. Both client-ID fields were stored
  but never sent, so a custom application ID did nothing; changing or clearing
  one now reconnects the bridge immediately.
- Activity frames are capped at five per rolling 20 seconds with at least one
  second between sends. Clears are counted and queued rather than bypassing
  the cap, so a paused or disabled source cannot spend extra frames.
- Crunchyroll timestamps now leave the extension in Unix seconds, matching
  YouTube Music. A length that disagrees with the known episode by more than
  2x is treated as an ad when unnamed; a named but unresolved length publishes
  metadata without a timer.
- A service-worker restart now publishes a hydrated playing tab as a text-only
  card instead of clearing it, until the content script supplies a fresh
  sample.
- The YouTube Music poll reuses cached static metadata while only progress,
  rate and paused state are re-read, and re-anchors non-1x playback at most
  every 2.5 seconds.
- Crunchyroll's mutation observer flushes at most once per 250 ms instead of
  once per animation frame, and does no work when the URL and video node are
  unchanged. The YouTube Music content script runs only in the top frame;
  Crunchyroll keeps its player iframe.
- Options toggles render from the storage-change event alone, so a save no
  longer reads storage and status twice.
- Added coverage for a clear while the bridge is down, a restored-only worker
  boot, saved client IDs reaching the host, two tabs of one site, and two
  profiles sharing one client ID.

## [1.3.2] - 2026-11-30

- Crunchyroll presence no longer reads the YouTube Music display settings. The
  card always shows the full series name, a clean season/episode and episode
  title, artwork with a series tooltip, both watch buttons and a complete
  progress bar; turning detailed mode off for YouTube Music no longer leaves a
  bare, static-looking Crunchyroll card.
- Display settings are now labelled per site: the YouTube Music group keeps the
  same three switches, and a Crunchyroll group states plainly that it has no
  display options. No new storage key was added.

## [1.3.1] - 2026-11-30

- Mode 1's listening clock keeps counting through song changes, repeats and
  next, and an active session survives a browser or extension restart instead
  of starting over. Once the extension observes the stop, the clock clears
  after 30 seconds of continuous inactivity; a tab that simply goes quiet (a
  vanished content script looks the same as playing) still expires at the
  five-minute idle window.
- Mode 2 now shows detailed track progress and the album with its artist
  whenever they are available, even if there is no artwork. The listen/watch and
  album/artist buttons remain optional.

## [1.3.0] - 2026-11-29

- Minimal mode's listening anchor now lives in `chrome.storage.local` under
  `listenSession`, so one clock keeps counting across a service-worker
  suspension, an extension reload and a browser restart while playback is
  continuous. The expiry rules are unchanged: the anchor is cleared after 10 s
  (`LISTEN_GRACE_MS`) without playback and the activity after 5 min
  (`IDLE_CLEAR_MS`), so a browser opened the next morning starts a fresh clock.
- A continuing play refreshes the stored stamp at most once every 5 s
  (`LISTEN_PERSIST_INTERVAL_MS`); play start, pause and anchor clear still
  write immediately. Detailed mode is unchanged.

## [1.2.0] - 2026-11-29

- Minimal mode is now one listening-session uptime clock. Its anchor lives in
  `chrome.storage.session` (`listenSession`) and survives song changes, next,
  loops, repeats and MV3 service-worker suspension. Stopping playback drops
  timestamps at once; after 10 s (`LISTEN_GRACE_MS`) the anchor is cleared and
  after 5 min (`IDLE_CLEAR_MS`) the activity is cleared entirely. Both stages
  are computed from stored timestamps, so a late wake lands in the right stage.
  Detailed mode is unchanged.
## [1.1.0] - 2026-11-28

- Added remembered display settings: the minimal clock (start only, counts up) is the default, with switches for the detailed clock and the listen/watch and album/artist buttons; buttons stay on by default and the minimal anchor restarts on MV3 suspension.

## [1.0.3] - 2026-11-28

- A changed live total no longer overwrites a remembered one for the same identity without ownership evidence. A stale read mid-track keeps the remembered total on the outgoing card and in the cache; a near-zero playhead on a freshly owned source, a coherent new identity, or a genuinely different track still publishes its own live total. No playhead is invented.

## [1.0.2] - 2026-11-28

- Timestamps now come only from a measured playhead: a sample with no position publishes without a timer instead of inventing a 0:00 start, and a real zero still reads 0:00.
- A reconnect no longer replays an expired pair: the host sends the last activity only while its end is still in the future, so a stale card cannot come back as elapsed-only.
- A timed track's last known total is remembered in local storage for up to 1000 tracks with no expiry. A cold play rebuilds with that total instead of showing a bare elapsed timer, while a fresh live total always wins.
- Missing title, artist and album text is warmed from the cache only for the exact confirmed video ID: a mismatched or unknown ID borrows nothing, and no artwork, link or playhead is invented.
- Hidden-tab loops and throttled polls no longer leave the timer stuck: a large backward playhead jump re-anchors the card, and playback at a rate Discord cannot represent re-anchors each tick so elapsed time stays with the media.
