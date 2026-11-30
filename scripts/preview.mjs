#!/usr/bin/env node
// Live-preview publisher. Brave loads packages/<name> unpacked straight from the
// repository's main worktree, so a finished build made elsewhere must be mirrored
// there byte-exact. Refuses a destination dirty outside the named package: those
// edits belong to another lane. Every copied file is verified by SHA-256. A
// successful publish writes a hash manifest beside the destination; --verify
// re-reads the destination against that manifest so "live matches build" is a
// command with an exit code instead of a habit. No dependencies.
// Usage: node scripts/preview.mjs <package> --from <worktree-root|package-dir>
//        [--to <checkout-root>] [--check] [--verify] [--dry-run] [--help]
// Exit 0 = synced/verified/planned, 1 = drift or dirty outside package, 2 = bad args.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NEXT = "Next: open chrome://extensions and click Reload.";
const SKIP = new Set([".git", "node_modules", "docs", "native"]);
const MANIFEST_DIR = ".worktrees";
const HELP = [
  "preview - mirror a finished package into the live preview checkout",
  "",
  "Usage: node scripts/preview.mjs <package> --from <worktree-root|package-dir>",
  "       [--to <checkout-root>] [--check] [--verify] [--dry-run] [--help]",
  "",
  "  --check    verify the checkout matches the source without writing",
  "  --verify   re-read the DESTINATION against the manifest written by a publish",
  "  --dry-run  list the plan without writing",
  "  --to <dir> destination checkout root (default: repository main worktree)",
  "Copies runtime (.js .mjs .html .css, manifest.json) and test(s)/ files byte-exact.",
  "Refuses .git, node_modules, docs/, native/ and files outside <package>.",
  "Publish rewrites only the published package's bun.lock workspace version;",
  "--check/--verify fail on lock-vs-manifest disagreement, naming the package.",
  "Manifest: <destination>/.worktrees/preview-manifest-<package>.json (gitignored).",
].join("\n");

function bad(msg) { console.error("preview: " + msg); process.exit(2); }

function mainWorktree() {
  try {
    const text = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: HERE, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const first = /^worktree\s+(.+)$/m.exec(text);
    return first ? first[1] : HERE;
  } catch { return HERE; }
}

function sourceDir(from, name) {
  const viaRoot = join(from, "packages", name);
  if (existsSync(join(viaRoot, "manifest.json"))) return viaRoot;
  if (existsSync(join(from, "manifest.json"))) return from;
  bad("no manifest.json for " + name + " under --from " + from);
}

function walk(dir, base) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || /\.md$/i.test(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join("/"));
  }
  return out;
}

function classify(path) {
  const parts = path.split("/");
  if (parts.some((p) => SKIP.has(p))) return null;
  if (/\.md$/i.test(path)) return null;
  if (parts[0] === "test" || parts[0] === "tests") return "test";
  if (/\.(js|mjs|html|css)$/i.test(path) || parts[0] === "manifest.json") return "runtime";
  return null;
}

function dirtyOutside(root, name) {
  let text;
  try {
    text = execFileSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) { return ["cannot read destination status: " + error.message]; }
  const inside = "packages/" + name + "/";
  // .worktrees/ is script-owned scratch (worktrees and hash manifests), never a lane's source edit.
  return text.split(/\r?\n/).map((line) => line.slice(3)).filter(Boolean)
    .map((p) => p.includes(" -> ") ? p.split(" -> ").pop() : p)
    .filter((p) => !p.startsWith(inside) && !p.startsWith(MANIFEST_DIR + "/") && p !== MANIFEST_DIR && !(p === "bun.lock" && lockSelfEdit(root, name)));
}

function sha(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function lockBlock(text, name) {
  const key = "\"packages/" + name + "\": {";
  const i = text.indexOf(key);
  if (i < 0) return null;
  const open = text.indexOf("{", i);
  let depth = 0, quoted = false, escaped = false;
  for (let j = open; j < text.length; j++) {
    const ch = text[j];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") quoted = false;
      continue;
    }
    if (ch === "\"") quoted = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { start: i, body: text.slice(i, j + 1) };
    }
  }
  return null;
}

function lockVersion(text, name) {
  const block = lockBlock(text, name);
  if (!block) return null;
  const m = /"version"\s*:\s*"([^"]+)"/.exec(block.body);
  return m ? m[1] : null;
}

function rewriteLock(text, name, version) {
  const block = lockBlock(text, name);
  if (!block) return null;
  const m = /("version"\s*:\s*")([^"]+)(")/.exec(block.body);
  if (!m) return null;
  const body = block.body.slice(0, m.index) + m[1] + version + m[3] + block.body.slice(m.index + m[0].length);
  return text.slice(0, block.start) + body + text.slice(block.start + block.body.length);
}

function manifestVersion(root, name) {
  try { return JSON.parse(readFileSync(join(root, "packages", name, "manifest.json"), "utf8")).version; }
  catch { return null; }
}

function lockProblems(root, name) {
  const p = join(root, "bun.lock");
  if (!existsSync(p)) return ["bun.lock missing"];
  const want = manifestVersion(root, name);
  if (!want) return ["cannot read manifest version for " + name];
  const got = lockVersion(readFileSync(p, "utf8"), name);
  if (got === null) return ["no workspace entry for packages/" + name];
  return got === want ? [] : [name + ": manifest " + want + " != bun.lock " + got];
}

function lockSelfEdit(root, name) {
  try {
    const head = execFileSync("git", ["-C", root, "show", "HEAD:bun.lock"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const want = manifestVersion(root, name);
    return want ? rewriteLock(head, name, want) === readFileSync(join(root, "bun.lock"), "utf8") : false;
  } catch { return false; }
}

function syncLock(root, name) {
  const p = join(root, "bun.lock");
  const text = existsSync(p) ? readFileSync(p, "utf8") : null;
  const want = manifestVersion(root, name);
  if (text === null || !want) { console.error("LOCK cannot sync " + name + ": missing lock or manifest"); process.exit(1); }
  const next = rewriteLock(text, name, want);
  if (next === null) { console.error("LOCK no workspace entry for " + name); process.exit(1); }
  if (next !== text) { const tmp = p + ".tmp"; writeFileSync(tmp, next); renameSync(tmp, p); }
  process.stdout.write("LOCK " + name + " " + want + " (synced)\n");
}

function gitRev(dir) {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return "(unknown)"; }
}

function manifestPath(root, name) {
  return join(root, MANIFEST_DIR, "preview-manifest-" + name + ".json");
}

function writeManifest(root, name, src, files) {
  const manifest = { version: 1, package: name, sourceCommit: gitRev(src), files: {} };
  for (const path of files) manifest.files[path] = sha(join(src, ...path.split("/")));
  const path = manifestPath(root, name);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n");
  renameSync(tmp, path);
  process.stdout.write("preview: manifest " + path + "\n");
}

function runVerify(root, name) {
  const path = manifestPath(root, name);
  if (!existsSync(path)) { console.error("preview: verify FAILED: no manifest " + path); process.exit(1); }
  let manifest;
  try { manifest = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { console.error("preview: verify FAILED: unreadable manifest " + path + ": " + error.message); process.exit(1); }
  if (manifest.package !== name) { console.error("preview: verify FAILED: manifest package " + manifest.package + " != " + name); process.exit(1); }

  const dest = join(root, "packages", name);
  const expected = manifest.files ?? {};
  let problems = 0;
  for (const file of Object.keys(expected).sort()) {
    const d = join(dest, ...file.split("/"));
    if (!existsSync(d)) { console.error("MISSING " + file); problems++; continue; }
    const got = sha(d);
    if (got !== expected[file]) { console.error("MISMATCH " + file + ": expected " + expected[file] + ", got " + got); problems++; }
    else process.stdout.write("MATCH " + file + "\n");
  }
  if (!existsSync(dest)) { console.error("MISSING package directory " + dest); problems++; }
  else for (const file of walk(dest, dest).filter(classify).sort()) {
    if (!(file in expected)) { console.error("UNEXPECTED " + file); problems++; }
  }
  for (const p of lockProblems(root, name)) { console.error("LOCK-MISMATCH " + p); problems++; }
  process.stdout.write("preview: verify " + name + " @ " + (manifest.sourceCommit ?? "(unknown)") + ": " + (problems ? problems + " problem(s)" : "OK") + "\n");
  process.exit(problems ? 1 : 0);
}

const argv = process.argv.slice(2);
if (argv.includes("--help")) { process.stdout.write(HELP + "\n"); process.exit(0); }
let name = null, from = null, to = null, check = false, dry = false, verify = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--check") check = true;
  else if (a === "--verify") verify = true;
  else if (a === "--dry-run") dry = true;
  else if (a === "--from" || a === "--to") {
    if (!argv[i + 1]) bad(a + " needs a directory");
    if (a === "--from") from = resolve(argv[++i]); else to = resolve(argv[++i]);
  } else if (!a.startsWith("--") && name === null) name = a;
  else bad("unknown argument " + a);
}
if (!name) bad("usage: preview <package> --from <worktree-root|package-dir> [--to <root>] [--check] [--verify] [--dry-run]");
if (!/^[\w.-]+$/.test(name)) bad("invalid package name " + name);
const destRoot = to ?? mainWorktree();
if (verify) runVerify(destRoot, name);
if (!from) bad("--from is required unless --verify");
const src = sourceDir(from, name);
if (!existsSync(src)) bad("source package not found: " + src);
const dest = join(destRoot, "packages", name);
const outside = dirtyOutside(destRoot, name);
if (outside.length) {
  process.stdout.write("REFUSE " + destRoot + " has modifications outside packages/" + name + ":\n");
  for (const p of outside) process.stdout.write("  " + p + "\n");
  process.stdout.write(NEXT + "\n");
  process.exit(1);
}
let lockDrift = 0;
if (check) for (const p of lockProblems(destRoot, name)) { console.error("LOCK-MISMATCH " + p); lockDrift++; }
const files = walk(src, src).filter(classify).sort();
let drift = lockDrift;
for (const path of files) {
  const s = join(src, path), d = join(dest, path);
  if (!check && !dry) { mkdirSync(dirname(d), { recursive: true }); copyFileSync(s, d); }
  const match = existsSync(d) && sha(s) === sha(d);
  if (!match) drift++;
  process.stdout.write((match ? "MATCH" : "MISMATCH") + " " + path + "\n");
}
if (!check && !dry && drift === 0) { writeManifest(destRoot, name, src, files); syncLock(destRoot, name); }
const action = check ? "checked " + files.length + " file(s), " + drift + " drift(s)"
  : dry ? "planned " + files.length + " file(s), " + drift + " would change"
  : "synced " + files.length + " file(s), " + drift + " mismatch(es)";
process.stdout.write("preview: " + name + " " + action + "\n" + NEXT + "\n");
process.exit(drift && !dry ? 1 : 0);
