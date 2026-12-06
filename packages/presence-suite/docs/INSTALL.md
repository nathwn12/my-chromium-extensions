# Install and host setup

## Extension

1. Open the browser's extensions page and turn on developer mode.
2. Choose **Load unpacked** and select `packages/presence-suite`.
3. Note the derived extension ID shown on the page; the host manifest is bound
   to it through the unpacked copy's key.

## Native host

From an unzipped release folder, double-click `setup.cmd` at the ZIP root. It
runs `scripts\setup.ps1` with the same arguments and pauses only when started
without arguments. The browser still needs **Load unpacked** from the printed
stable extension folder.

For scripted use, run from the package directory:

- `node scripts/install-host.mjs` writes the host files and registers them.
- `node scripts/install-host.mjs --check` verifies without writing.
- `node scripts/install-host.mjs --json` prints a machine-readable report.

The installer uses `HOST_NAME` and `INSTALL_DIR_NAME` from the script and the
payload list `host.cmd` + `host-manifest.json`. It copies only the pinned
release Node to `%LOCALAPPDATA%\presence-hosts\node.exe`, verifies the copy by
hash, and writes an ASCII-only `host.cmd` that resolves both Node and
`native/host.mjs` from its own folder. Moving or deleting the unzipped folder
therefore does not break the host. It registers the same host under Chrome,
Edge and Brave, then reads each registry default value back to verify it.

Install-host writes refuse pre-existing reparse points on the paths they
actually write: the host folder, its `native` subdirectory and
`presence-hosts\node.exe`. A reparse point above `%LOCALAPPDATA%` is resolved
and accepted. The unpacked extension folder is replaced only when its
`.install-state.json` names this suite, with a lexical containment check; it
is not covered by the named reparse-point refusal. Uninstall validates all
three of its targets before its first delete or removal.

Each install write goes to a unique temporary name in the destination folder.
The installer verifies the temporary file's real path, renames it to the final
name, and verifies the final real path. A file that escapes the resolved local
app-data folder is removed and the install reports a failed `safe write` check;
it never reports success with that file in place. A concurrent process holding
the same user rights can still replace the installed host, so this is not
immunity to that process.

`node scripts/uninstall-host.mjs` removes the registry keys, the host folder
and the unpacked extension folder. It removes the extension folder only when
its `.install-state.json` names this suite. The shared
`%LOCALAPPDATA%\presence-hosts\node.exe` stays in place because other
presence products use the same runtime; uninstall reports it but never deletes
it. `--check` only reports what is present.

The host is a single Node process speaking both sources: the worker's hello
selects the transport and an optional per-source ID map, and every activity
frame carries its `source`. The host acks activities by id and keeps the last
one per source for reconnects. A missing Discord client produces a waiting
status, never a crash.

## Moving the download folder and reinstalling

The source folder is not needed after install. `setup.ps1` copies the extension
to `%LOCALAPPDATA%\presence_suite-extension`, Node to
`%LOCALAPPDATA%\presence-hosts\node.exe`, and registers `host.cmd` in
`%LOCALAPPDATA%\presence_suite`. Moving the download folder to another drive or
deleting the folder leaves the installed host and the stable extension copy
working. The browser must load unpacked from
`%LOCALAPPDATA%\presence_suite-extension`. If you loaded unpacked from the moved
source folder, reload from the stable folder instead.

A reinstall from the new location uses the same host name
`com.nathwn12.presence_suite`, the same three per-browser HKCU keys and the
same stable folders. It overwrites those keys rather than adding another
registration, so two installs of this product share one host. With a matching
`.install-state.json` marker, `setup.ps1` replaces the extension folder in
place. Without that marker, it refuses to replace a foreign folder.

Discord RPC contention is separate from registration. The legacy
`crunchy-presence` and `youtube-music-presence` products have their own host
names and native host registrations, but all three products ship the same
Discord application id `1566530911514923188`. Installing a legacy product
alongside this suite can therefore produce competing cards in Discord. The
code does not arbitrate between them.
## Verify in the browser

Open the popup: the pill should move from Waiting to Connected when Discord is
running. Play a track on YouTube Music or an episode on Crunchyroll and confirm
the matching row fills in. Both switches start on; turning one off must clear
only that source's card.

## Requirements

Chromium 120+, the Discord desktop app, and a Node runtime for the installer.
No browser store is involved.
