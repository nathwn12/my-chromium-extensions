#!/usr/bin/env node
// Repo-owned worktree placement gate. CI and agents run this instead of the
// harness-only guard, so the rule lives in the repo it governs. Reads git's own
// worktree list, skips the main worktree, and fails on any other worktree
// outside <main>/.worktrees/. No dependencies.
// Usage: node scripts/check-worktrees.mjs [<repo>] [--json] [--help]
// Exit 0 = all non-main worktrees placed, 1 = misplaced, 2 = bad args/no repo.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HELP = [
  "check-worktrees - fail on git worktrees outside <repo>/.worktrees/",
  "",
  "Usage: node scripts/check-worktrees.mjs [<repo>] [--json] [--help]",
  "",
  "  <repo>   repository to inspect (default: this script's repository)",
  "  --json   structured report on stdout",
  "The main worktree is skipped; only it may live outside .worktrees/.",
  "Exit 0 clean, 1 misplaced worktree(s), 2 not a repository.",
].join("\n");

function norm(path) {
  let p = path;
  try { p = realpathSync.native(p); } catch { /* use the literal path */ }
  return resolve(p).replace(/[\\/]+$/, "").replace(/[\\/]/g, "/").toLowerCase();
}
function under(child, parent) {
  const c = norm(child), p = norm(parent);
  return c === p || c.startsWith(p + "/");
}
function list(repo) {
  const out = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  return out.split(/\r?\n/).filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9).trim());
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP + "\n"); process.exit(0); }
const json = argv.includes("--json");
const bad = (msg) => { console.error("check-worktrees: " + msg); process.exit(2); };
let positional = null;
for (const a of argv) {
  if (a === "--json") continue;
  else if (a.startsWith("-")) bad("unknown argument " + a);
  else if (positional === null) positional = a;
  else bad("too many arguments");
}
const repo = positional ? resolve(positional) : HERE;

let trees;
try { trees = list(repo); }
catch (error) { bad("not a git repository: " + repo + " (" + error.message + ")"); }

const main = trees[0] ?? repo;
const allowed = join(main, ".worktrees");
const findings = trees.slice(1).filter((t) => !under(t, allowed))
  .map((path) => ({ path, reason: "outside " + allowed }));

if (json) {
  process.stdout.write(JSON.stringify({ repo, main, allowed, checked: trees.length, findings }, null, 2) + "\n");
} else if (!findings.length) {
  process.stdout.write("worktrees: OK (" + trees.length + " worktree" + (trees.length === 1 ? "" : "s") + "; all non-main under " + allowed + ")\n");
} else {
  for (const f of findings) console.error("FAIL " + f.path + ": " + f.reason);
  console.error("worktrees: " + findings.length + " misplaced worktree(s); move with: git worktree move <path> " + allowed + "/<name>");
}
process.exit(findings.length ? 1 : 0);
