#!/usr/bin/env node
// Repo-owned no-worktree gate. CI and agents run this instead of the
// harness-only guard, so the rule lives in the repo it governs. Reads git's own
// worktree list and treats the main checkout as the only legal entry: this
// repository keeps one checkout, one active branch, one Git writer. A prunable
// entry counts as a failure, since it is stale worktree state either way. No
// dependencies.
// Usage: node scripts/check-worktrees.mjs [<repo>] [--json] [--help]
// Exit 0 = main checkout only, 1 = extra or prunable worktree, 2 = bad args/no repo.

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HELP = [
  "check-worktrees - fail on any git worktree besides the main checkout",
  "",
  "Usage: node scripts/check-worktrees.mjs [<repo>] [--json] [--help]",
  "",
  "  <repo>   repository to inspect (default: this script's repository)",
  "  --json   structured report on stdout",
  "Worktree creation is banned: the main checkout is the only allowed entry,",
  "every other worktree fails, and so does a prunable one.",
  "Exit 0 clean, 1 extra or prunable worktree(s), 2 not a repository.",
].join("\n");

export function parseWorktrees(listText) {
  const trees = [];
  let current = null;
  for (const line of listText.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice(9).trim(), prunable: null };
      trees.push(current);
    } else if (current && line.startsWith("prunable")) {
      current.prunable = line.slice(8).trim() || "stale administrative data";
    }
  }
  return trees;
}

export function violationsFor(trees) {
  const found = [];
  trees.forEach((tree, index) => {
    const reasons = [];
    if (index > 0) reasons.push("extra worktree; only the main checkout may exist");
    if (tree.prunable !== null) reasons.push("prunable (" + tree.prunable + ")");
    if (reasons.length) found.push({ path: tree.path, reason: reasons.join("; ") });
  });
  return found;
}

export function violations(listText) {
  return violationsFor(parseWorktrees(listText));
}

function list(repo) {
  return execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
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
  try { trees = parseWorktrees(list(repo)); }
  catch (error) { bad("not a git repository: " + repo + " (" + error.message + ")"); }

  const main = trees[0]?.path ?? repo;
  const findings = violationsFor(trees);

  if (json) {
    process.stdout.write(JSON.stringify({ repo, main, checked: trees.length, findings }, null, 2) + "\n");
  } else if (!findings.length) {
    process.stdout.write("worktrees: OK (main checkout only: " + main + ")\n");
  } else {
    for (const f of findings) console.error("FAIL " + f.path + ": " + f.reason);
    console.error("worktrees: " + findings.length + " extra or prunable worktree(s); remove with: git worktree remove <path>");
  }
  process.exit(findings.length ? 1 : 0);
}
