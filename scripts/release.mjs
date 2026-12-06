#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { buildPlan, validateActiveProduct, validatePackageName } from "./release-lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FLAGS = new Set(["--dry-run", "--commit", "--release"]);
const EXPLICIT_VERSION = /^\d+\.\d+\.\d+$/;
const USAGE =
  "usage: node scripts/release.mjs <package> [<package>...] <major|minor|patch|x.y.z> [--dry-run] [--commit]\n" +
  "       node scripts/release.mjs <package> <x.y.z> --release";

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function parseArgs(args) {
  const flags = new Set();
  const positional = [];
  for (const arg of args) {
    if (FLAGS.has(arg)) {
      if (flags.has(arg)) fail(`duplicate flag ${arg}`);
      flags.add(arg);
    } else if (arg.startsWith("--")) {
      fail(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const bump = positional.at(-1);
  const pkgs = positional.slice(0, -1);
  if (!bump || pkgs.length === 0) fail(USAGE);
  if (pkgs.some((pkg) => EXPLICIT_VERSION.test(pkg))) {
    fail("an explicit version applies to exactly one package and must come last: release.mjs <package> <x.y.z> [flags]");
  }
  for (const pkg of pkgs) {
    try { validatePackageName(pkg); validateActiveProduct(pkg); } catch (error) { fail(error.message); }
  }
  if (flags.has("--release")) {
    if (pkgs.length !== 1 || !EXPLICIT_VERSION.test(bump)) {
      fail("--release needs exactly one package and its current x.y.z: release.mjs <package> <x.y.z> --release");
    }
    for (const flag of ["--dry-run", "--commit"]) {
      if (flags.has(flag)) fail(`--release cannot be combined with ${flag}`);
    }
  }
  return { pkgs, bump, flags, dryRun: flags.has("--dry-run") };
}

function readInputs(root, pkgs) {
  const files = {};
  try { files["bun.lock"] = readFileSync(join(root, "bun.lock"), "utf8"); }
  catch { fail("bun.lock is missing"); }
  for (const pkg of pkgs) {
    for (const name of ["manifest.json", "package.json", "CHANGELOG.md"]) {
      const rel = `packages/${pkg}/${name}`;
      try { files[rel] = readFileSync(join(root, "packages", pkg, name), "utf8"); }
      catch (error) {
        if (name === "package.json" && error.code === "ENOENT") continue;
        fail(`${rel} is missing or unreadable for ${pkg}`);
      }
    }
    const researchRel = `packages/${pkg}/docs/RESEARCH.md`;
    try { files[researchRel] = readFileSync(join(root, "packages", pkg, "docs", "RESEARCH.md"), "utf8"); }
    catch (error) { if (error.code !== "ENOENT") fail(`${researchRel} is unreadable for ${pkg}`); }
  }
  return files;
}

// The workflow tags an annotated tag object, so the ref points at the tag and
// not at the commit. Peel it; a lightweight tag already points at the commit.
function tagCommit(tag) {
  const read = (path) => {
    const result = attempt("gh", ["api", path, "--jq", ".object.type + \" \" + .object.sha"], ROOT);
    const [kind, sha] = (result.stdout ?? "").trim().split(/\s+/);
    return result.status === 0 && kind && sha ? { kind, sha } : null;
  };
  const ref = read(`repos/nathwn12/my-chromium-extensions/git/ref/tags/${tag.replace("@", "%40")}`);
  if (!ref) return "";
  if (ref.kind === "commit") return ref.sha;
  if (ref.kind !== "tag") return `${ref.kind} ${ref.sha}`;
  const peeled = read(`repos/nathwn12/my-chromium-extensions/git/tags/${ref.sha}`);
  return peeled?.kind === "commit" ? peeled.sha : `${ref.kind} ${ref.sha}`;
}

// The readback compares the zip's own manifest, never a version inferred from
// a tag name. A small central-directory reader avoids a host unzip dependency.
function zipManifestVersion(zip) {
  const buf = readFileSync(zip);
  const EOCD = 0x06054b50;
  const CENTRAL = 0x02014b50;
  const LOCAL = 0x04034b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(offset) !== CENTRAL) return null;
    const method = buf.readUInt16LE(offset + 10);
    const compressed = buf.readUInt32LE(offset + 20);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const local = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString("utf8").replace(/\\/g, "/");
    if (name === "manifest.json") {
      if (buf.readUInt32LE(local) !== LOCAL) return null;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + compressed);
      const raw = method === 0 ? data : method === 8 ? inflateRawSync(data) : null;
      if (!raw) return null;
      return JSON.parse(raw.toString("utf8")).version;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

function run(command, args, root) {
  const text = [command, ...args].join(" ");
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.error) fail(`${text} failed: ${result.error.message}`);
  if (result.status !== 0) fail(`${text} failed with exit ${result.status}: ${(result.stderr ?? "").trim()}`);
  return result.stdout ?? "";
}

function attempt(command, args, root) {
  return spawnSync(command, args, { cwd: root, encoding: "utf8", windowsHide: true });
}

function git(args, root) {
  return run("git", args, root);
}

const { pkgs, bump, flags, dryRun } = parseArgs(process.argv.slice(2));
const files = readInputs(ROOT, pkgs);

if (flags.has("--release")) {
  const pkg = pkgs[0];
  const head = git(["rev-parse", "HEAD"], ROOT).trim();
  const manifestRel = `packages/${pkg}/manifest.json`;
  let manifest;
  try { manifest = JSON.parse(files[manifestRel]); }
  catch (error) { fail(`${manifestRel} is not JSON: ${error.message}`); }
  if (manifest.version !== bump) {
    fail(`requested version ${bump} does not match ${manifestRel} version ${manifest.version}; bump, commit and push first`);
  }
  const dirty = git(["status", "--porcelain"], ROOT).split("\n").map((line) => line.trim()).filter(Boolean);
  if (dirty.length > 0) {
    fail(`refusing to dispatch: working tree is dirty (${dirty.length} path(s): ${dirty.slice(0, 5).join(", ")}); commit or stash first`);
  }
  const dispatchArgs = ["workflow", "run", "release.yml", "-R", "nathwn12/my-chromium-extensions", "-f", `product=${pkg}`, "-f", `sha=${head}`];
  const dispatch = attempt("gh", dispatchArgs, ROOT);
  if (dispatch.error || dispatch.status !== 0) {
    console.error(`release: gh workflow run failed: ${(dispatch.stderr ?? dispatch.error?.message ?? "").trim()}`);
    console.error(`release: tag ${pkg} was NOT moved`);
    process.exit(1);
  }
  const id = /actions\/runs\/(\d+)/.exec(dispatch.stdout ?? "")?.[1];
  if (!id) {
    console.error("release: workflow run URL was missing from gh output; tag was NOT moved");
    process.exit(1);
  }
  console.log(`dispatched ${pkg} ${bump} at ${head}: run ${id}`);
  let watch = attempt("gh", ["run", "watch", id, "-R", "nathwn12/my-chromium-extensions", "--exit-status", "--interval", "10"], ROOT);
  // A run dispatched seconds ago can 404 while the API catches up; that is not a
  // failed release. Retry a bounded number of times before believing it.
  for (let tries = 0; tries < 8 && /404|Not Found/i.test(`${watch.stdout ?? ""}${watch.stderr ?? ""}`); tries += 1) {
    sleep(5000);
    watch = attempt("gh", ["run", "watch", id, "-R", "nathwn12/my-chromium-extensions", "--exit-status", "--interval", "10"], ROOT);
  }
  if (watch.error || watch.status !== 0) {
    console.error(`release: workflow run ${id} did not succeed: ${(watch.stderr ?? watch.error?.message ?? "").trim()}`);
    console.error(`release: tag ${pkg} was NOT moved`);
    process.exit(1);
  }
  const view = attempt("gh", ["release", "view", pkg, "-R", "nathwn12/my-chromium-extensions", "--json", "tagName,isDraft,assets"], ROOT);
  let published;
  try { published = JSON.parse(view.stdout ?? ""); }
  catch { published = null; }
  const assetNames = (published?.assets ?? []).map((asset) => asset.name);
  if (view.status !== 0 || published?.tagName !== pkg || published?.isDraft !== false || !assetNames.includes(`${pkg}.zip`)) {
    console.error(`release: readback disagrees for ${pkg}: expected a published release with ${pkg}.zip`);
    console.error(`release: tag ${pkg} was NOT moved`);
    process.exit(1);
  }
  const tmp = mkdtempSync(join(tmpdir(), "release-readback-"));
  let assetVersion;
  try {
    const download = attempt("gh", ["release", "download", pkg, "-R", "nathwn12/my-chromium-extensions", "--pattern", `${pkg}.zip`, "--dir", tmp], ROOT);
    if (download.error || download.status !== 0) throw new Error((download.stderr ?? download.error?.message ?? "").trim());
    assetVersion = zipManifestVersion(join(tmp, `${pkg}.zip`));
  } catch (error) {
    console.error(`release: cannot read ${pkg}.zip from the published release: ${error.message}`);
    console.error(`release: tag ${pkg} was NOT moved`);
    process.exit(1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (assetVersion !== bump) {
    console.error(`release: ${pkg}.zip manifest version ${assetVersion ?? "(unknown)"} does not match ${manifestRel} version ${bump}`);
    console.error(`release: tag ${pkg} was NOT moved`);
    process.exit(1);
  }
  const refText = tagCommit(pkg);
  if (refText !== head) {
    console.error(`release: tag ${pkg} readback points at ${refText || "(unknown)"}, expected commit ${head}`);
    console.error(`release: tag ${pkg} was NOT moved`);
    process.exit(1);
  }
  console.log(`verified ${pkg} ${bump} at ${head} (run ${id}); the workflow moves refs/tags/${pkg} last`);
  process.exit(0);
}
let plan;
try { plan = buildPlan({ pkgs, bump, date: new Date().toISOString().slice(0, 10), files }); }
catch (error) { fail(error.message); }

const owners = new Map(plan.writes.map((write) => [
  write.path,
  write.path === "bun.lock" ? pkgs.join(", ") : write.path.split("/")[1],
]));
const dirtyLines = git(["status", "--porcelain", "--", ...plan.writes.map((write) => write.path)], ROOT)
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean);
if (dirtyLines.length > 0) {
  const names = dirtyLines.map((line) => {
    const path = line.slice(3).trim();
    return owners.has(path) ? `${path} (for ${owners.get(path)})` : line;
  }).join(", ");
  if (dryRun) {
    console.error(`release: note: a real run would refuse; dirty write paths: ${names}`);
  } else {
    fail(`refusing to overwrite modified files: ${names}; commit or stash first`);
  }
}

if (dryRun) {
  console.log("dry run: no files written");
  for (const entry of plan.packages) console.log(`${entry.pkg}: ${entry.current} -> ${entry.next}`);
  for (const write of plan.writes) console.log(`would write ${write.path}: ${write.note}`);
} else {
  for (const write of plan.writes) {
    writeFileSync(join(ROOT, ...write.path.split("/")), write.content);
    console.log(`wrote ${write.path}: ${write.note}`);
  }
}

const commands = [plan.commands.add, plan.commands.commit];
console.log(dryRun ? "would run:" : "run:");
for (const command of commands) console.log(`  ${command}`);
for (const pkg of pkgs) {
  console.log(`note: ${pkg} is the only release for this product; every run overwrites it in place and force-moves refs/tags/${pkg}; no versioned release is created`);
}

if (dryRun) process.exit(0);
if (flags.has("--commit")) {
  git(["add", ...plan.writes.map((write) => write.path)], ROOT);
  const commitArgs = ["commit", "-m", plan.commitMessage];
  if (plan.commitBody) commitArgs.push("-m", plan.commitBody);
  git(commitArgs, ROOT);
}
