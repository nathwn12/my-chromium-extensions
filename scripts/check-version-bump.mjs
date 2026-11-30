#!/usr/bin/env node
// Working-tree version-bump gate. A user-visible change to a package's runtime
// files must bump that package's version in the same change: the manifest and
// the top released CHANGELOG heading must both differ from the base revision.
// Reports every offending package; never stops at the first one. No deps.
// Usage: node scripts/check-version-bump.mjs [--base <rev>] [--json] [--help]
//        [--allow-unversioned "<glob>"]
// Exit 0 = no runtime drift or every drift bumped, 1 = missing bump, 2 = bad args.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rel = (...parts) => parts.join("/");
const RUNTIME = /\.(js|mjs|html|css)$/i;
const FIX = "patch bump to the same version in manifest.json, package.json, bun.lock entry and CHANGELOG.md";
const HELP = [
  "check-version-bump - require a version bump for changed package runtime files",
  "",
  "Usage: node scripts/check-version-bump.mjs [--base <rev>] [--json]",
  "       [--allow-unversioned <glob>] [--help]",
  "",
  "  --base <rev>             compare the working tree to <rev> (default HEAD)",
  "  --allow-unversioned <g>  exempt packages matching glob (repeatable)",
  "  --json                   structured result on stdout",
  "Runtime = .js .mjs .html .css and manifest.json; test/, tests/, native/, docs and",
  "*.md are ignored. No packages/ directory is a clean no-op.",
].join("\n");

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function atBase(base, path) {
  try { return git(["show", base + ":" + path]); } catch { return null; }
}

function readIf(path) {
  return existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), "utf8") : null;
}

function isRuntime(path) {
  const parts = path.split("/");
  if (parts[0] !== "packages" || parts.length < 3) return false;
  if (parts.slice(2).some((p) => p === "test" || p === "tests" || p === "native" || p === "docs")) return false;
  if (/\.md$/i.test(path)) return false;
  return RUNTIME.test(path) || /(^|\/)manifest\.json$/i.test(path);
}

function manifestVersion(text) {
  if (text === null) return null;
  try { const v = JSON.parse(text).version; return typeof v === "string" ? v : null; }
  catch { return null; }
}

function topHeading(text) {
  if (text === null) return null;
  const found = [...text.matchAll(/^##\s+\[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]);
  return found.length ? found[0] : null;
}

function globMatches(glob, name) {
  const source = glob.split("*").map((s) => s.replace(/[^\w*?.-]/g, "\\$&")).join(".*");
  return new RegExp("^" + source + "$").test(name);
}

export function runCheck(base, exempt = []) {
  let changed;
  try {
    const tracked = git(["diff", "--name-only", base, "--", "packages"]);
    const extra = git(["ls-files", "--others", "--exclude-standard", "--", "packages"]);
    changed = [...new Set((tracked + extra).split("\n").filter(Boolean))].filter(isRuntime);
  } catch (error) {
    return { ok: false, fatal: "cannot read base " + base + ": " + error.message, changed: [] };
  }
  const byPackage = new Map();
  for (const path of changed) {
    const name = path.split("/")[1];
    if (!byPackage.has(name)) byPackage.set(name, []);
    byPackage.get(name).push(path);
  }
  const problems = [];
  for (const [name, files] of [...byPackage].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (exempt.some((g) => globMatches(g, name))) continue;
    const dir = rel("packages", name);
    const manifestRel = rel(dir, "manifest.json");
    const changelogRel = rel(dir, "CHANGELOG.md");
    const from = manifestVersion(atBase(base, manifestRel));
    const to = manifestVersion(readIf(manifestRel));
    const oldHead = topHeading(atBase(base, changelogRel));
    const newHead = topHeading(readIf(changelogRel));
    if (from !== to && oldHead !== newHead) continue;
    problems.push({
      package: name, files: files.sort(), fix: FIX,
      manifest: { base: from ?? "(none)", worktree: to ?? "(none)" },
      changelog: { base: oldHead ?? "(none)", worktree: newHead ?? "(none)" },
      message: "runtime changed in " + name + " but version not bumped (" + manifestRel + ": " + (from ?? "(none)") + " -> " + (to ?? "(none)") + "; " + changelogRel + ": " + (oldHead ?? "(none)") + " -> " + (newHead ?? "(none)") + "); " + FIX,
    });
  }
  return { ok: problems.length === 0, problems, changed };
}

function parseArgs(argv) {
  let base = "HEAD", json = false;
  const exempt = [];
  const bad = (msg) => { console.error("check-version-bump: " + msg); process.exit(2); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help") { process.stdout.write(HELP + "\n"); process.exit(0); }
    else if (a === "--json") json = true;
    else if (a === "--base") { if (!argv[i + 1]) bad("--base needs a revision"); base = argv[++i]; }
    else if (a === "--allow-unversioned") { if (!argv[i + 1]) bad("--allow-unversioned needs a glob"); exempt.push(argv[++i]); }
    else bad("unknown argument " + a);
  }
  return { base, json, exempt };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { base, json, exempt } = parseArgs(process.argv.slice(2));
  const result = runCheck(base, exempt);
  const count = result.changed.length;
  const summary = result.fatal ? "version-bump: " + result.fatal
    : count === 0 ? "version-bump: no runtime files changed (base " + base + ")"
    : result.ok ? "version-bump: OK (" + count + " runtime files, versions bumped)"
    : "version-bump: " + result.problems.length + " package(s) need a version bump";
  if (json) {
    const payload = { ok: result.ok, base, files: count, problems: result.problems, fatal: result.fatal ?? null, summary };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  } else {
    if (result.fatal) process.stdout.write("FAIL " + result.fatal + "\n");
    for (const p of result.problems) {
      process.stdout.write("FAIL " + p.package + ": " + p.files.join(", ") + "\n");
      process.stdout.write("     fix: " + p.fix + "\n");
    }
    process.stdout.write(summary + "\n");
  }
  process.exit(result.ok ? 0 : 1);
}
