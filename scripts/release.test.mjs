import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(ROOT, "scripts");
const tempRoots = [];
const today = new Date().toISOString().slice(0, 10);

after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function git(args, cwd) {
  return spawnSync(
    "git",
    ["-c", "user.name=Release Test", "-c", "user.email=release@example.com", ...args],
    { cwd, encoding: "utf8", windowsHide: true },
  );
}

// Each case runs the real CLI from a copied script tree inside a throwaway git
// repo, so dirty-tree and commit/tag/push checks are real git state, not mocks.
function fixture({ versions = { "audio-normalizer": "1.2.3", "slowed-reverb": "2.4.5" }, overrides = {}, eol = "\n", remote = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), "release-test-"));
  tempRoots.push(base);
  const dir = join(base, "repo");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(join(SCRIPTS, "release.mjs"), join(dir, "scripts", "release.mjs"));
  const libSource = join(SCRIPTS, "release-lib.mjs");
  if (existsSync(libSource)) copyFileSync(libSource, join(dir, "scripts", "release-lib.mjs"));

  for (const [pkg, version] of Object.entries(versions)) {
    const pkgDir = join(dir, "packages", pkg);
    mkdirSync(pkgDir, { recursive: true });
    const manifest = { manifest_version: 3, name: pkg, version };
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify(manifest, null, 2).split("\n").join(eol) + eol);
    const packageJson = { name: pkg, private: true, version, scripts: { test: "echo ok" } };
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify(packageJson, null, 2).split("\n").join(eol) + eol);
    const changelog = [
      "# Changelog", "", "## [Unreleased]", "",
      "## [" + version + "] - 2026-01-01", "", "- initial", "",
    ];
    writeFileSync(join(pkgDir, "CHANGELOG.md"), changelog.join(eol));
  }

  const lock = [
    "{",
    "  \"lockfileVersion\": 2,",
    "  \"workspaces\": {",
    "    \"\": {},",
    ...Object.entries(versions).flatMap(([pkg, version]) => [
      "    \"packages/" + pkg + "\": {",
      "      \"name\": \"" + pkg + "\",",
      "      \"version\": \"" + version + "\",",
      "    },",
    ]),
    "    \"other\": \"keep\",",
    "  },",
    "  \"packages\": {},",
    "}",
    "",
  ].join(eol);
  writeFileSync(join(dir, "bun.lock"), lock);
  for (const [rel, content] of Object.entries(overrides)) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  assert.equal(git(["init", "-q"], dir).status, 0);
  // Detach from the machine's global core.hooksPath: a commit-message hook must
  // not decide whether the release CLI works.
  const noHooks = join(base, "nohooks");
  mkdirSync(noHooks, { recursive: true });
  assert.equal(git(["config", "core.hooksPath", noHooks], dir).status, 0);
  // A CI runner has no ambient identity, and the CLI commits without -c flags.
  assert.equal(git(["config", "user.name", "Release Test"], dir).status, 0);
  assert.equal(git(["config", "user.email", "release@example.com"], dir).status, 0);
  assert.equal(git(["add", "-A"], dir).status, 0);
  assert.equal(git(["commit", "-qm", "init"], dir).status, 0);
  let remoteDir = null;
  if (remote) {
    remoteDir = join(base, "remote.git");
    assert.equal(git(["init", "--bare", "-q", remoteDir], base).status, 0);
    assert.equal(git(["remote", "add", "origin", remoteDir], dir).status, 0);
  }
  return { base, dir, remoteDir };
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [join(dir, "scripts", "release.mjs"), ...args], {
    cwd: dir, encoding: "utf8", windowsHide: true,
  });
}

function read(dir, rel) {
  return readFileSync(join(dir, rel), "utf8");
}

function snapshot(dir) {
  const files = ["bun.lock"];
  for (const pkg of ["audio-normalizer", "slowed-reverb"]) {
    for (const name of ["manifest.json", "package.json", "CHANGELOG.md"]) files.push("packages/" + pkg + "/" + name);
  }
  return Object.fromEntries(files.map((rel) => [rel, read(dir, rel)]));
}

test("CLI: one multi-package patch bump writes both packages and the lock", () => {
  const { dir } = fixture();
  const result = runCli(dir, ["audio-normalizer", "slowed-reverb", "patch"]);
  assert.equal(result.status, 0, result.stderr);
  for (const [pkg, next, prev] of [["audio-normalizer", "1.2.4", "1.2.3"], ["slowed-reverb", "2.4.6", "2.4.5"]]) {
    assert.equal(JSON.parse(read(dir, "packages/" + pkg + "/manifest.json")).version, next, pkg);
    assert.equal(JSON.parse(read(dir, "packages/" + pkg + "/package.json")).version, next, pkg);
    const log = read(dir, "packages/" + pkg + "/CHANGELOG.md");
    assert.match(log, /^## \[Unreleased\]\r?\n\r?\n## \[/m, pkg + " keeps an empty Unreleased");
    assert.match(log, new RegExp("^## \\[" + next + "\\] - " + today + "\\r?$", "m"), pkg + " promotes today's heading");
    assert.match(log, new RegExp("^## \\[" + next + "\\] - " + today + "\\r?\n\\r?\n## \\[" + prev.replaceAll(".", "\\.") + "\\]", "m"), pkg + " new release sits above the previous one");
  }
  const lock = read(dir, "bun.lock");
  assert.match(lock, /"packages\/audio-normalizer": \{\r?\n\s+"name": "audio-normalizer",\r?\n\s+"version": "1\.2\.4"/);
  assert.match(lock, /"packages\/slowed-reverb": \{\r?\n\s+"name": "slowed-reverb",\r?\n\s+"version": "2\.4\.6"/);
  assert.match(lock, /"other": "keep"/, "unrelated workspace is untouched");
  assert.doesNotMatch(result.stdout, /git (tag|push)\b/, "no local tag or push commands");
});

test("CLI: a package that dates its version in RESEARCH.md gets that row from the bump", () => {
  const research = [
    "# Research notes", "",
    "| Date | Claim | Evidence |",
    "| --- | --- | --- |",
    "| 2026-01-01 | The package version is 1.2.3. | manifest, package, lock and changelog |",
    "",
  ].join("\n");
  const { dir } = fixture({ overrides: { "packages/audio-normalizer/docs/RESEARCH.md": research } });
  const result = runCli(dir, ["audio-normalizer", "minor"]);
  assert.equal(result.status, 0, result.stderr);
  const rows = read(dir, "packages/audio-normalizer/docs/RESEARCH.md")
    .split(/\r?\n/)
    .filter((line) => line.includes("The package version is"));
  assert.equal(rows.length, 2, "the earlier row survives and the new one is appended");
  assert.match(rows[0], /1\.2\.3/, "history is not rewritten");
  assert.match(rows[1], new RegExp("\\| " + today + " \\| The package version is 1\\.3\\.0\\."), "records the version after the bump");
  assert.match(result.stdout, /docs\/RESEARCH\.md: recorded 1\.3\.0/, "the write is reported");
});

test("CLI: RESEARCH.md without version rows is not rewritten", () => {
  const research = "# Research notes\n\n| Date | Claim | Evidence |\n| --- | --- | --- |\n| 2026-01-01 | Selectors are layered. | peer |\n";
  const { dir } = fixture({ overrides: { "packages/audio-normalizer/docs/RESEARCH.md": research } });
  const result = runCli(dir, ["audio-normalizer", "patch"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read(dir, "packages/audio-normalizer/docs/RESEARCH.md"), research);
  assert.doesNotMatch(result.stdout, /RESEARCH\.md/, "a file with no version rows is not a write");
});

test("CLI: one disagreeing package blocks every package before any write", () => {
  const { dir } = fixture({
    overrides: {
      "packages/slowed-reverb/package.json": JSON.stringify({ name: "slowed-reverb", version: "9.9.9" }, null, 2) + "\n",
    },
  });
  const before = snapshot(dir);
  const result = runCli(dir, ["audio-normalizer", "slowed-reverb", "patch"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /slowed-reverb/, "the disagreeing package is named");
  assert.match(result.stderr, /package\.json/, "the disagreement is named");
  assert.deepEqual(snapshot(dir), before, "nothing was written");
});

test("CLI: an explicit version is rejected for two packages", () => {
  const { dir } = fixture();
  const before = snapshot(dir);
  const result = runCli(dir, ["audio-normalizer", "slowed-reverb", "1.2.4"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exactly one package/);
  assert.deepEqual(snapshot(dir), before);
});

test("CLI: a version in the package position explains that it must come last", () => {
  const { dir } = fixture();
  const before = snapshot(dir);
  const result = runCli(dir, ["audio-normalizer", "5.9.0", "presence-suite"]);
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr.trim(),
    "release: an explicit version applies to exactly one package and must come last: release.mjs <package> <x.y.z> [flags]",
  );
  assert.deepEqual(snapshot(dir), before, "nothing was written");
});

test("CLI: dirty-path refusal fires only for a path about to be written", () => {
  const unrelated = fixture();
  writeFileSync(join(unrelated.dir, "README.md"), "unrelated work\n");
  const okUnrelated = runCli(unrelated.dir, ["audio-normalizer", "patch"]);
  assert.equal(okUnrelated.status, 0, okUnrelated.stderr);
  assert.equal(JSON.parse(read(unrelated.dir, "packages/audio-normalizer/manifest.json")).version, "1.2.4");

  const otherPackage = fixture();
  writeFileSync(join(otherPackage.dir, "packages/slowed-reverb/CHANGELOG.md"), "uncommitted slowed-reverb notes\n");
  const okOther = runCli(otherPackage.dir, ["audio-normalizer", "patch"]);
  assert.equal(okOther.status, 0, okOther.stderr);

  const written = fixture();
  const logPath = join(written.dir, "packages/audio-normalizer/CHANGELOG.md");
  writeFileSync(logPath, read(written.dir, "packages/audio-normalizer/CHANGELOG.md") + "dirty\n");
  const before = snapshot(written.dir);
  const refused = runCli(written.dir, ["audio-normalizer", "patch"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /packages\/audio-normalizer\/CHANGELOG\.md/);
  assert.deepEqual(snapshot(written.dir), before, "a refusal writes nothing");
});

test("CLI: --dry-run writes nothing and makes commit a no-op", () => {
  const { dir } = fixture();
  const before = snapshot(dir);
  const result = runCli(dir, ["audio-normalizer", "slowed-reverb", "patch", "--dry-run", "--commit"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(dir), before, "no file changed");
  assert.match(result.stdout, /git add packages\/audio-normalizer\/manifest\.json/);
  assert.match(result.stdout, /git commit -m "release: bump 2 packages" -m "audio-normalizer 1\.2\.4, slowed-reverb 2\.4\.6"/);
  assert.doesNotMatch(result.stdout, /git (tag|push)\b/, "no tag or push commands in the plan");
  assert.match(git(["log", "-1", "--pretty=%s"], dir).stdout, /^init$/m, "no commit was made");
  assert.equal(git(["tag", "-l"], dir).stdout.trim(), "", "no tag was made");
});

test("CLI: --commit stages only the written files", () => {
  const { dir } = fixture();
  writeFileSync(join(dir, "README.md"), "unrelated work\n");
  const result = runCli(dir, ["audio-normalizer", "patch", "--commit"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(["log", "-1", "--pretty=%s"], dir).stdout.trim(), "release(audio-normalizer): 1.2.4");
  const staged = git(["show", "--pretty=format:", "--name-only", "HEAD"], dir).stdout.split("\n").filter(Boolean).sort();
  assert.deepEqual(staged, [
    "bun.lock",
    "packages/audio-normalizer/CHANGELOG.md",
    "packages/audio-normalizer/manifest.json",
    "packages/audio-normalizer/package.json",
  ]);
  assert.match(git(["status", "--porcelain"], dir).stdout, /README\.md/, "unrelated file stays unstaged");
});

test("CLI: --tag and --push are gone; --commit leaves tags alone", () => {
  const { dir } = fixture();
  for (const flag of ["--tag", "--push"]) {
    const result = runCli(dir, ["audio-normalizer", "patch", flag]);
    assert.notEqual(result.status, 0, flag);
    assert.match(result.stderr, /unknown flag/);
  }
  const committed = fixture();
  const result = runCli(committed.dir, ["audio-normalizer", "patch", "--commit"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(["tag", "-l"], committed.dir).stdout.trim(), "", "no tag created locally");
});

test("CLI: CRLF files keep their line endings", () => {
  const { dir } = fixture({ eol: "\r\n" });
  const result = runCli(dir, ["audio-normalizer", "patch"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(read(dir, "packages/audio-normalizer/CHANGELOG.md"), /## \[1\.2\.4\] - /);
  for (const rel of ["packages/audio-normalizer/manifest.json", "packages/audio-normalizer/package.json", "packages/audio-normalizer/CHANGELOG.md", "bun.lock"]) {
    const raw = read(dir, rel);
    assert.ok(raw.includes("\r\n"), rel + " stays CRLF");
    assert.equal(raw.replace(/\r\n/g, "").includes("\n"), false, rel + " has no bare LF");
  }
});

test("lib: bump parsing and comparison are pure and named", async () => {
  const lib = await import("./release-lib.mjs");
  assert.deepEqual(lib.parseBump("major", 2), { kind: "increment", part: 0 });
  assert.deepEqual(lib.parseBump("minor", 2), { kind: "increment", part: 1 });
  assert.deepEqual(lib.parseBump("patch", 2), { kind: "increment", part: 2 });
  assert.deepEqual(lib.parseBump("1.2.4", 1), { kind: "explicit", version: [1, 2, 4] });
  assert.throws(() => lib.parseBump("1.2.4", 2), /exactly one package/);
  assert.throws(() => lib.parseBump("1.2", 1), /x\.y\.z/);
  assert.equal(lib.compare([1, 2, 3], [1, 2, 4]), -1);
  assert.equal(lib.compare([2, 0, 0], [1, 9, 9]), 1);
  assert.equal(lib.compare([1, 2, 3], [1, 2, 3]), 0);
  assert.deepEqual(lib.bumpVersion([1, 2, 3], lib.parseBump("minor", 1)), [1, 3, 0]);
});

test("lib: changelog promotion keeps an empty Unreleased and CRLF", async () => {
  const lib = await import("./release-lib.mjs");
  const raw = "# Changelog\r\n\r\n## [Unreleased]\r\n\r\n## [1.0.0] - 2026-01-01\r\n\r\n- old\r\n";
  assert.equal(
    lib.promoteChangelog(raw, "1.0.1", "2026-11-28"),
    "# Changelog\r\n\r\n## [Unreleased]\r\n\r\n## [1.0.1] - 2026-11-28\r\n\r\n## [1.0.0] - 2026-01-01\r\n\r\n- old\r\n",
  );
  assert.equal(
    lib.promoteChangelog("## [Unreleased]\n\n- pending\n\n## [1.0.0] - 2026-01-01\n", "1.0.1", "2026-11-28"),
    "## [Unreleased]\n\n## [1.0.1] - 2026-11-28\n\n- pending\n\n## [1.0.0] - 2026-01-01\n",
  );
  assert.throws(() => lib.promoteChangelog("# no unreleased\n", "1.0.1", "2026-11-28"), /Unreleased/);
  assert.equal(lib.formatJson("{\r\n  \"version\": \"1.0.0\"\r\n}\r\n", { version: "1.0.1" }), "{\r\n  \"version\": \"1.0.1\"\r\n}\r\n");
});

test("lib: bun.lock workspace rewrite touches only the named entry", async () => {
  const lib = await import("./release-lib.mjs");
  const raw = [
    "{",
    "  \"workspaces\": {",
    "    \"audio-normalizer\": { \"version\": \"1.0.0\" },",
    "    \"packages/audio-normalizer\": {",
    "      \"name\": \"audio-normalizer\",",
    "      \"version\": \"1.0.0\",",
    "    },",
    "    \"packages/slowed-reverb\": {",
    "      \"name\": \"slowed-reverb\",",
    "      \"version\": \"2.0.0\",",
    "    },",
    "  },",
    "}",
    "",
  ].join("\n");
  const expected = raw.replace(
    "    \"packages/audio-normalizer\": {\n      \"name\": \"audio-normalizer\",\n      \"version\": \"1.0.0\",",
    "    \"packages/audio-normalizer\": {\n      \"name\": \"audio-normalizer\",\n      \"version\": \"1.0.1\",",
  );
  assert.equal(lib.rewriteLockVersion(raw, "audio-normalizer", "1.0.1"), expected);
  assert.equal(lib.readLockVersion(raw, "slowed-reverb"), "2.0.0");
  assert.throws(() => lib.rewriteLockVersion(raw, "missing", "1.0.0"), /packages\/missing/);
});

test("lib: buildPlan and validatePlan agree on writes, tags and commit message", async () => {
  const lib = await import("./release-lib.mjs");
  const files = {
    "bun.lock": [
      "{", "  \"workspaces\": {",
      "    \"packages/audio-normalizer\": { \"name\": \"audio-normalizer\", \"version\": \"1.2.3\" },",
      "    \"packages/slowed-reverb\": { \"name\": \"slowed-reverb\", \"version\": \"2.4.5\" },",
      "  },", "}", "",
    ].join("\n"),
  };
  for (const [pkg, version] of [["audio-normalizer", "1.2.3"], ["slowed-reverb", "2.4.5"]]) {
    files["packages/" + pkg + "/manifest.json"] = JSON.stringify({ name: pkg, version });
    files["packages/" + pkg + "/package.json"] = JSON.stringify({ name: pkg, version });
    files["packages/" + pkg + "/CHANGELOG.md"] = "## [Unreleased]\n\n## [" + version + "] - 2026-01-01\n";
  }
  const plan = lib.buildPlan({ pkgs: ["audio-normalizer", "slowed-reverb"], bump: "patch", date: "2026-11-28", files });
  assert.deepEqual(lib.validatePlan(plan), []);
  assert.equal("tags" in plan, false, "the plan carries no tags");
  assert.equal(plan.commitMessage, "release: bump 2 packages");
  assert.equal(plan.commitBody, "audio-normalizer 1.2.4, slowed-reverb 2.4.6");
  assert.deepEqual(plan.writes.map((write) => write.path), [
    "packages/audio-normalizer/manifest.json",
    "packages/audio-normalizer/package.json",
    "packages/audio-normalizer/CHANGELOG.md",
    "packages/slowed-reverb/manifest.json",
    "packages/slowed-reverb/package.json",
    "packages/slowed-reverb/CHANGELOG.md",
    "bun.lock",
  ]);
  assert.match(lib.validatePlan({ ...plan, writes: [] }).join(" "), /writes/);
  files["packages/slowed-reverb/manifest.json"] = JSON.stringify({ name: "slowed-reverb", version: "2.4.5" }).replace("2.4.5", "7.7.7");
  assert.throws(
    () => lib.buildPlan({ pkgs: ["audio-normalizer", "slowed-reverb"], bump: "patch", date: "2026-11-28", files }),
    /slowed-reverb/,
  );
});

test("CLI: --dry-run names the one in-place release and its product tag", () => {
  const { dir } = fixture();
  const before = snapshot(dir);
  const result = runCli(dir, ["audio-normalizer", "patch", "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /audio-normalizer is the only release for this product/);
  assert.match(result.stdout, /overwrites it in place and force-moves refs\/tags\/audio-normalizer/);
  assert.match(result.stdout, /no versioned release is created/);
  assert.doesNotMatch(result.stdout, /audio-normalizer@<version>/);
  assert.deepEqual(snapshot(dir), before);
});

function zipWithManifest(version, method) {
  const name = Buffer.from("manifest.json");
  const plain = Buffer.from(JSON.stringify({ version }));
  const data = method === 0 ? plain : deflateRawSync(plain);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(plain.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(plain.length, 24);
  central.writeUInt16LE(name.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt16LE(central.length + name.length, 12);
  eocd.writeUInt16LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, eocd]);
}


test("CLI: the release zip readback parses the zip own manifest", () => {
  const source = readFileSync(join(SCRIPTS, "release.mjs"), "utf8");
  const start = source.indexOf("function zipManifestVersion");
  const end = source.indexOf("function run(", start);
  assert.ok(start > 0 && end > start, "the zip reader is present");
  const readVersion = new Function("readFileSync", "inflateRawSync",
    `${source.slice(start, end)}\nreturn zipManifestVersion;`)(readFileSync, inflateRawSync);
  const { dir } = fixture();
  for (const method of [0, 8]) {
    const zip = join(dir, `readback-${method}.zip`);
    writeFileSync(zip, zipWithManifest("1.2.3", method));
    assert.equal(readVersion(zip), "1.2.3", `zip method ${method}`);
  }
});

test("CLI: --release refuses a dirty tree with a named reason", () => {
  const { dir } = fixture();
  writeFileSync(join(dir, "scratch-dirty.txt"), "scratch\n");
  const before = snapshot(dir);
  const result = runCli(dir, ["audio-normalizer", "1.2.3", "--release"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to dispatch: working tree is dirty/);
  assert.match(result.stderr, /scratch-dirty\.txt/);
  assert.deepEqual(snapshot(dir), before);
});

test("CLI: --release refuses a version that is not in the manifest", () => {
  const { dir } = fixture();
  const result = runCli(dir, ["audio-normalizer", "9.9.9", "--release"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match packages\/audio-normalizer\/manifest\.json version 1\.2\.3/);
});

test("CLI: --release needs one package with its current explicit version", () => {
  const { dir } = fixture();
  for (const args of [["audio-normalizer", "patch", "--release"], ["audio-normalizer", "slowed-reverb", "1.2.3", "--release"]]) {
    const result = runCli(dir, args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--release needs exactly one package/);
  }
});

test("CLI: --release dispatches no versioned tag and verifies the stable release", () => {
  const source = readFileSync(join(SCRIPTS, "release.mjs"), "utf8");
  const main = source.indexOf("const { pkgs, bump, flags, dryRun }");
  const start = source.indexOf('if (flags.has("--release")) {', main);
  const block = source.slice(start, source.indexOf("\nlet plan;", start));
  assert.match(block, /"workflow", "run"/);
  assert.ok(block.includes("\"-f\", `product=${pkg}`"), "the dispatch names the product");
  assert.ok(block.includes("\"-f\", `sha=${head}`"), "the dispatch pins the SHA");
  assert.doesNotMatch(block, /-f `tag=/, "no versioned tag input is sent");
  assert.doesNotMatch(block, /\$\{pkg\}@/);
  assert.match(block, /"run", "watch"/);
  assert.match(block, /"release", "view"/);
  assert.match(block, /"release", "download"/);
  assert.match(block, /zipManifestVersion\(/, "the zip's own manifest is read");
  assert.match(block, /assetVersion !== bump/, "asset version is checked against the manifest at HEAD");
  assert.match(block, /tagCommit\(pkg\)/, "the product tag readback is peeled before it is compared");
  assert.match(block, /404\|Not Found/i, "a run that has not appeared yet is retried, not reported as failed");
  assert.match(source, /function sleep\(ms\)/, "the retry waits between attempts");
  assert.match(block, /refText !== head/, "the peeled commit must equal the dispatch SHA");
  const helper = source.slice(source.indexOf("function tagCommit"), source.indexOf("function run("));
  assert.match(helper, /git\/ref\/tags\//, "reads the tag ref");
  assert.match(helper, /git\/tags\//, "peels an annotated tag object");
  assert.match(helper, /kind === "commit"/, "accepts a lightweight tag pointing at the commit");
  const reader = source.slice(source.indexOf("function zipManifestVersion"), source.indexOf("function run("));
  assert.match(reader, /inflateRawSync/, "deflated zip entries are decoded without a host unzip");
  assert.match(reader, /name === "manifest\.json"/);
  assert.ok(block.indexOf('"workflow", "run"') < block.indexOf('"run", "watch"'), "dispatch precedes the wait");
  assert.ok(block.indexOf('"run", "watch"') < block.indexOf('"release", "view"'), "wait precedes readback");
  assert.ok(block.indexOf('"release", "view"') < block.indexOf('"release", "download"'), "view precedes zip readback");
  assert.doesNotMatch(block, /tag", "-f"|push", "--force"/, "--release never moves a tag locally");
  assert.match(block, /tag \$\{pkg\} was NOT moved/);
});

test("semver-gt compares numeric triples in both directions", () => {
  const compare = (a, b) => spawnSync(process.execPath, [join(SCRIPTS, "semver-gt.mjs"), a, b], { encoding: "utf8", windowsHide: true });
  assert.equal(compare("1.10.0", "1.9.0").status, 0, "1.10.0 over 1.9.0 is allowed");
  assert.equal(compare("1.9.0", "1.10.0").status, 1, "1.9.0 over 1.10.0 is refused");
  assert.equal(compare("1.3.1", "1.3.0").status, 0);
  assert.equal(compare("1.3.0", "1.3.0").status, 1);
});

test("CLI: a retired product is refused before any plan or dispatch", () => {
  const { dir } = fixture({ versions: { "crunchy-presence": "1.3.4" } });
  const before = read(dir, "packages/crunchy-presence/manifest.json");
  const result = runCli(dir, ["crunchy-presence", "patch", "--dry-run"]);
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /crunchy-presence is not an active release product/);
  assert.match(result.stderr, /active: audio-normalizer, slowed-reverb, presence-suite/);
  assert.doesNotMatch(result.stdout, /dry run: no files written|would write/);
  assert.equal(read(dir, "packages/crunchy-presence/manifest.json"), before, "no file was written");
});

test("CLI: an active product still plans a dry bump", () => {
  const { dir } = fixture({ versions: { "presence-suite": "1.2.3" } });
  const result = runCli(dir, ["presence-suite", "patch", "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /presence-suite: 1\.2\.3 -> 1\.2\.4/);
  assert.match(result.stdout, /would write packages\/presence-suite\/manifest\.json/);
  assert.equal(JSON.parse(read(dir, "packages/presence-suite/manifest.json")).version, "1.2.3", "dry run wrote nothing");
});
