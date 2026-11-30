#!/usr/bin/env node
// Untracked-litter gate. Tracked modifications are not findings: this checkout
// is intentionally dirty with a published preview. Only files git reports as
// untracked and not ignored are findings. No dependencies.
// Usage: node scripts/check-litter.mjs [<repo>] [--allow <glob>] [--json] [--help]
// Exit 0 = no untracked litter, 1 = untracked file(s), 2 = bad args/no repo.

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HELP = [
  "check-litter - fail on untracked files that are not ignored",
  "",
  "Usage: node scripts/check-litter.mjs [<repo>] [--allow <glob>] [--json] [--help]",
  "",
  "  <repo>          repository to inspect (default: this script's repository)",
  "  --allow <glob>  exempt a repo-relative path (repeatable; * and ? supported)",
  "  --json          structured report on stdout",
  "Tracked modifications are never findings; this checkout carries a live preview.",
  "Exit 0 clean, 1 untracked file(s), 2 not a repository.",
].join("\n");

function globMatches(glob, path) {
  let re = "";
  for (const c of glob) {
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else re += /[\w./-]/.test(c) ? c : "\\" + c;
  }
  return new RegExp("^" + re + "$").test(path);
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP + "\n"); process.exit(0); }
const json = argv.includes("--json");
const bad = (msg) => { console.error("check-litter: " + msg); process.exit(2); };
const allow = [];
let positional = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") continue;
  else if (a === "--allow") { if (!argv[i + 1]) bad("--allow needs a glob"); allow.push(argv[++i]); }
  else if (a.startsWith("-")) bad("unknown argument " + a);
  else if (positional === null) positional = a;
  else bad("too many arguments");
}
const repo = positional ? resolve(positional) : HERE;

let text;
try {
  text = execFileSync("git", ["-C", repo, "-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
} catch (error) { bad("not a git repository: " + repo + " (" + error.message + ")"); }

const findings = text.split(/\r?\n/).filter((l) => l.startsWith("??")).map((l) => l.slice(3).trim())
  .filter((p) => p && !allow.some((g) => globMatches(g, p)));

if (json) {
  process.stdout.write(JSON.stringify({ repo, allow, checked: findings.length, findings }, null, 2) + "\n");
} else if (!findings.length) {
  process.stdout.write("litter: OK (no untracked files in " + repo + ")\n");
} else {
  for (const p of findings) console.error("FAIL " + p + ": untracked and not ignored");
  console.error("litter: " + findings.length + " untracked file(s); delete them or add an --allow glob");
}
process.exit(findings.length ? 1 : 0);
