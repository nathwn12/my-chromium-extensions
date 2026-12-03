#!/usr/bin/env node
// The gate is proved red on synthetic git output: no second worktree is created.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { violations } from "./check-worktrees.mjs";

const SCRIPT = fileURLToPath(new URL("./check-worktrees.mjs", import.meta.url));
const ROOT = dirname(SCRIPT);

const MAIN_ONLY = [
  "worktree Q:/repo",
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "",
].join("\n");

const EXTRA = [
  "worktree Q:/repo",
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "",
  "worktree Q:/repo/.worktrees/lane",
  "HEAD 2222222222222222222222222222222222222222",
  "branch refs/heads/lane",
  "",
].join("\n");

const PRUNABLE_MAIN = [
  "worktree Q:/repo",
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "prunable gitdir file points to non-existent location",
  "",
].join("\n");

test("one-entry list yields no violation", () => {
  assert.deepEqual(violations(MAIN_ONLY), []);
});

test("two-entry list yields one violation naming the extra path", () => {
  const found = violations(EXTRA);
  assert.equal(found.length, 1);
  assert.equal(found[0].path, "Q:/repo/.worktrees/lane");
});

test("a prunable entry fails even as the only worktree", () => {
  const found = violations(PRUNABLE_MAIN);
  assert.equal(found.length, 1);
  assert.match(found[0].reason, /prunable/);
});

test("CLI exits 0 on this main-only repository", () => {
  const run = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /main checkout only/);
});
