# Repository policy

- Root policy is cross-cutting only. What is true of one package stays with that package: package-level policy lives in that package's AGENTS.md as a delta from this file; package facts, versions and paths belong to their owning source or generated docs.
- One fact has one home. Cite or generate it; never retype it into a policy, README or plan.
- Change control runs in order: plan, spec, decision record, code. A superseded decision stays visible and is marked, never silently removed.
- A worker changes only files inside its own seam. Verify a handover by hash, not by promise.
- Every claim in a change report carries the command and its exit code. A claim without a command is unverified; a check that never failed proves nothing.
- Do not add a build step, a new transport, or a publishing path to an extension without a recorded decision; procedure and current state belong in guides, not here.
- Audio verification makes no sound: no autoplay, no headed browser, no muted audio test. If a browser-based audio check is unavoidable, stop and get explicit approval before running it.
- Local-only stays local: no account, telemetry, or browser-to-cloud bridge. Presence traffic stays on the declared local messaging path.
- Do not edit the vendored checker or its pin to make a red gate pass; a mismatch is a signal to investigate, not a reason to weaken the gate.

## Live preview surface

- Pre-release development may run in an isolated worktree, but this checkout is the owner's live preview: Brave loads unpacked straight from `packages/<name>`.
- Before a user-visible change is reported ready, mirror it into that checkout: runtime files and their tests byte-exact, versions consistent; name `chrome://extensions` -> Reload in the handback, so the owner is never asked to sync.
- A user-visible change bumps the version and CHANGELOG in the same change, not a later release pass; shipping is separate from previewing.
- A worktree-only build is a change still under test; say so plainly in the handback.

## Worktrees and litter

- Worktrees live at `<repo>/.worktrees/<name>` (the harness sets `worktree.directory=".worktrees"`); a worktree in a system temp directory is forbidden and a brief naming one is defective — the root check enforces this via the worktree-location gate (`scripts/check-worktrees.mjs`). `.git/info/exclude` is local-only; the tracked `.gitignore` line is what counts.
- Mechanical gates the root check enforces: a version bump in the same change, worktree location, no untracked litter, and preview hash verification.

## One writer per lockfile

- `bun.lock` is shared by every package, so mirroring a package without its lock entry leaves the checkout incoherent (this happened — a manifest version one patch ahead of the lock's, `check-versions.mjs` exit 1). A single publish step owns the lock: it collects every pending version cell and writes the lock once; no package-level mirror writes the lock directly. Ceiling: the window is only dangerous when two publishes overlap. Upgrade trigger: the first overlapped publish or the first lock conflict, whichever comes first.
