# Universal self-updater

Change control record for `update.cmd`, the external Windows process that keeps this developer-mode checkout aligned with `origin/main`.

## Plan

1. Anchor one lean batch script at the checkout root (`%~dp0`) so it works from any current directory.
2. Fetch with `--prune`, then preserve local state before any overwrite: stash dirty tracked and untracked files, and pin HEAD to a local backup ref.
3. Force-reset to `origin/main`, gate on `bun run check`, and roll back to the backup ref on a red gate.
4. On a green gate, print the three manifest versions and tell the owner to reload `chrome://extensions`; optionally trigger that reload over an existing CDP endpoint.
5. Offer daily scheduling through Task Scheduler, and a read-only check mode.

## Spec

The updater is a `.cmd` file outside the extensions. It adds no extension permission, transport, storage, or telemetry; extension code is untouched.

- Working directory: `cd /d "%~dp0"` first; every Git command runs at the checkout root.
- Modes: default forced update; `--help`; `--check`; `--install-task`; `--uninstall-task`. Any other argument exits 2 with usage.
- `--check`: `git fetch --prune origin` and report whether `origin/main` differs from `HEAD`. Read-only: no reset, no stash, no branch writes.
- Default forced update, in order:
  1. `git fetch --prune origin` (abort on failure before touching the tree).
  2. If `git status --porcelain --untracked-files=all` reports any change, `git stash push --include-untracked -m "auto-updater <timestamp>"`.
  3. Record `git rev-parse HEAD` and write `git branch -f _pre-update-backup HEAD` (local ref only; never pushed).
  4. `git reset --hard origin/main`.
  5. Print that stashed edits remain recoverable via `git stash list` and `_pre-update-backup`.
  6. Gate: `bun run check`. On failure, `git reset --hard _pre-update-backup`, do not drop any stash, and exit 3.
  7. On success, read `version` from the `audio-normalizer`, `slowed-reverb`, and `presence-suite` manifests and print `Next: chrome://extensions -> Reload`.
  8. If `MY_CHROMIUM_EXTENSIONS_CDP` is set and reachable, an inline `node -e` snippet calls `/json/list` and sends `Page.reload` to the `chrome://extensions` tab over CDP. No extra files or dependencies; no browser is ever launched.
- Scheduled task: `MyChromiumExtensionsSelfUpdate`, daily at 03:00, pointing at `update.cmd` in this checkout. Installed with `schtasks /Create ... /F`, removed with `schtasks /Delete ... /F`.
- Exit codes: `0` success (or check completed), `1` Git or tool failure, `2` bad argument, `3` gate failure with rollback, `4` scheduled-task failure.
- Forbidden operations: `git push`, deleting branches, dropping stashes, editing extension files, launching a browser.

## Decision record

Decision: one universal external `.cmd` anchored to the developer-mode checkout, rather than in-extension or per-extension update machinery.

Consequences:

- The checkout self-heals from GitHub even if a local edit or generated file drifted.
- The extension bundles stay byte-identical to what ships; no new MV3 host permissions, no background polling, no store dependency.
- The owner sees the new local version and reloads Brave/Chrome/Edge when ready, or lets CDP reload an already-open extensions tab.
- Caveat: commit `update.cmd` before the first scheduled run. If an untracked copy of the updater is stashed while it is running, Windows may lose the batch stream; a tracked copy is replaced during reset instead.

### Alternatives rejected

- **In-extension updater**: impossible under MV3. Extension resources are read-only and fetched remote code is blocked; an extension cannot rewrite its own unpacked checkout.
- **Chrome Web Store `chrome.runtime.requestUpdateCheck`**: store-only and irrelevant here; nothing is published to a store and this checkout loads unpacked.
- **Native messaging host per extension**: would require a host binary, manifest registration, a bridge from each extension, and new permissions for every extension; far too heavy for a local checkout sync.
- **Pull-only helper without force**: drift and untracked litter would block adoption; forced sync with a pre-overwrite stash and backup ref gives the same reliability with a recovery path.

## Usage

```cmd
update.cmd                  :: forced update from origin/main
update.cmd --check          :: read-only fetch + difference report
update.cmd --install-task   :: register daily 03:00 scheduled task
update.cmd --uninstall-task :: remove scheduled task
update.cmd --help           :: usage without syncing
```

Optional CDP auto-reload: start the browser yourself with remote debugging enabled, then set `MY_CHROMIUM_EXTENSIONS_CDP` (for example `http://127.0.0.1:9222`) in the user or process environment before running the updater or the scheduled task. If the endpoint is unset or unreachable, the updater only prints the Reload instruction.

## Safety properties

- Dirty edits are preserved in a timestamped `auto-updater ...` stash, including untracked files, before any overwrite.
- `_pre-update-backup` always pins the pre-reset `HEAD` locally, so recovery does not depend on reflog or stash ordering.
- The `bun run check` gate runs after adopting `origin/main`; a red gate restores `_pre-update-backup` and leaves the stash intact.
- `--check` and `--help` never write to Git; `--check` only fetches.
- No push, no branch deletion, no stash drop, no browser launch, no extension file edits.

## Rollback procedure

If the gate fails, the script rolls back automatically. To recover manually:

```cmd
git reset --hard _pre-update-backup
git stash list
git stash pop
```

Apply `git stash pop` only after confirming the checkout is back on the intended commit. `_pre-update-backup` is overwritten on the next successful stash/backup step and is never pushed.

## Verification

Run `cmd /c update.cmd --help`, `cmd /c update.cmd --check`, `bun run docs:lint`, `node scripts/check-litter.mjs`, and `node scripts/check-worktrees.mjs`. Forced sync is not run as part of this change's verification.
