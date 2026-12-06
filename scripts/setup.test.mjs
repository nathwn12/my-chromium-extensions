import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { NODE_EXE_SHA256, shippedFiles } from "./payload.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SETUP = path.join(ROOT, "scripts", "setup.ps1");
const PACKAGE = "presence-suite";
// setup.ps1 installs the suite under an underscore host dir, not the package slug.
const HOST_DIR = "presence_suite";
const FIXTURE_ENV = "MY_CHROMIUM_EXTENSIONS_NODE_FIXTURE";
const tempRoots = [];

function sha256File(file) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes;
    while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function productionPin() {
  const source = readFileSync(SETUP, "utf8");
  const match = source.match(/\$script:ExpectedNodeSha256\s*=\s*'([0-9a-f]{64})'/);
  assert.ok(match, "setup.ps1 must pin a literal runtime sha256");
  return { source, hash: match[1] };
}

function snapshotTree(root) {
  const entries = new Map();
  const walk = (dir, base) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(base, full).split(path.sep).join("/");
      if (entry.isDirectory()) walk(full, base);
      else entries.set(rel, sha256File(full));
    }
  };
  walk(root, root);
  return [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([rel, hash]) => `${rel}:${hash}`).join("\n");
}

function freshTemp(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function assertNoAncestorRuntime(releaseRoot) {
  let dir = path.dirname(releaseRoot);
  for (let depth = 0; depth < 4; depth += 1) {
    assert.equal(
      existsSync(path.join(dir, "runtime", "node.exe")),
      false,
      `unexpected runtime/node.exe above the release fixture: ${dir}`,
    );
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

function copyReleaseFiles(source, destination, files) {
  mkdirSync(destination, { recursive: true });
  for (const rel of files) {
    const from = path.join(source, ...rel.split("/"));
    const to = path.join(destination, ...rel.split("/"));
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

function makeRelease(runtimeExe) {
  const releaseRoot = freshTemp("wdr-setup-release-");
  const pkgDir = path.join(ROOT, "packages", PACKAGE);
  const files = shippedFiles(PACKAGE);
  assert.ok(files.includes("manifest.json"), `${PACKAGE} release has no manifest.json`);
  assert.ok(
    !files.includes("package.json"),
    `${PACKAGE} release must not ship package.json; the fixture must match the zip payload`,
  );
  copyReleaseFiles(pkgDir, releaseRoot, files);
  const scriptsDir = path.join(releaseRoot, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  for (const name of ["setup.ps1", "setup.cmd", "install-extension.mjs"]) {
    copyFileSync(path.join(ROOT, "scripts", name), path.join(scriptsDir, name));
  }
  if (runtimeExe) {
    const target = path.join(releaseRoot, "runtime", "node.exe");
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(runtimeExe, target);
  } else {
    assertNoAncestorRuntime(releaseRoot);
  }
  return releaseRoot;
}

function runSetup(releaseRoot, localAppData, extraArgs = []) {
  return spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(releaseRoot, "scripts", "setup.ps1"),
      "-LocalAppData",
      localAppData,
      "-SkipRegistry",
      ...extraArgs,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
  );
}

function output(result) {
  return `${result.stdout ?? ""}
${result.stderr ?? ""}`;
}

function samePath(a, b) {
  const left = statSync(a, { throwIfNoEntry: false });
  const right = statSync(b, { throwIfNoEntry: false });
  if (left?.ino && right?.ino) return left.dev === right.dev && left.ino === right.ino;
  return a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
}

// The seam accepts only the production-pinned executable: no caller hash override.
function fixtureExecutable(t, pinned) {
  if (process.platform !== "win32") {
    t.skip("setup.ps1 is a Windows PowerShell installer");
    return null;
  }
  const raw = process.env[FIXTURE_ENV];
  if (!raw) {
    t.skip(`set ${FIXTURE_ENV} to the pinned node.exe (sha256 ${pinned}) to exercise the real install`);
    return null;
  }
  const candidate = path.resolve(raw);
  assert.ok(statSync(candidate, { throwIfNoEntry: false })?.isFile(), `${FIXTURE_ENV} is not a file: ${candidate}`);
  assert.equal(sha256File(candidate), pinned, `${FIXTURE_ENV} is not the pinned release runtime`);
  const version = spawnSync(candidate, ["-v"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  assert.equal(version.status, 0, output(version));
  const major = Number((version.stdout.match(/^v(\d+)\./) ?? [])[1]);
  assert.ok(major >= 22, `${FIXTURE_ENV} is not Node 22+: ${version.stdout}`);
  return candidate;
}

after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

test("setup.ps1 pins one fixed runtime hash with no caller override", () => {
  const { source, hash } = productionPin();
  assert.equal(hash, NODE_EXE_SHA256);
  const params = source.slice(0, source.indexOf("Set-StrictMode"));
  assert.doesNotMatch(params, /sha/i, "the caller cannot override the pinned runtime hash");
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.ok(workflow.includes(`NODE_EXE_SHA256: ${hash}`), "release pins the same runtime hash");
});

test("setup refuses an unzipped release with no bundled runtime", (t) => {
  if (process.platform !== "win32") return t.skip("setup.ps1 is a Windows PowerShell installer");
  const releaseRoot = makeRelease(null);
  const localAppData = freshTemp("wdr-setup-local-");
  const result = runSetup(releaseRoot, localAppData, ["-Check"]);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+node bundle/);
  assert.match(result.stdout, /no bundled runtime\/node\.exe/);
  assert.equal(existsSync(path.join(localAppData, "presence-hosts", "node.exe")), false);
});

test("setup refuses a corrupt bundled runtime", (t) => {
  if (process.platform !== "win32") return t.skip("setup.ps1 is a Windows PowerShell installer");
  const releaseRoot = makeRelease(null);
  const runtime = path.join(releaseRoot, "runtime", "node.exe");
  mkdirSync(path.dirname(runtime), { recursive: true });
  writeFileSync(runtime, "this is not a PE executable\n");
  const result = runSetup(releaseRoot, freshTemp("wdr-setup-local-"), ["-Check"]);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+node bundle/);
});

test("setup refuses a real runtime whose bytes no longer match the pin", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const runtime = path.join(releaseRoot, "runtime", "node.exe");
  const bytes = readFileSync(runtime);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(runtime, bytes);
  const result = runSetup(releaseRoot, freshTemp("wdr-setup-local-"), ["-Check"]);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+node bundle/);
  assert.match(result.stdout, /SHA256 mismatch for bundled node\.exe/);
  assert.ok(result.stdout.includes(hash));
});

test("offline bundle installs the host and payload, then -Check stays green", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = freshTemp("wdr-setup-local-");
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  const installDir = path.join(localAppData, HOST_DIR);
  const hostCmdPath = path.join(installDir, "host.cmd");
  assert.ok(
    existsSync(hostCmdPath),
    `installer did not create ${hostCmdPath}; check the ${PACKAGE} install-dir wiring: ${output(install)}`,
  );
  for (const label of [
    "node portable",
    "extension payload",
    "payload native/host.mjs",
    "payload config.js",
    "host package.json",
    "host.cmd",
    "host-manifest.json",
  ]) {
    assert.ok(install.stdout.includes(`PASS  ${label}`), `${label}: ${output(install)}`);
  }

  const extensionDir = path.join(localAppData, `${HOST_DIR}-extension`);
  const portable = path.join(localAppData, "presence-hosts", "node.exe");
  assert.equal(sha256File(portable), hash);
  assert.ok(existsSync(path.join(extensionDir, "manifest.json")));
  assert.ok(existsSync(path.join(extensionDir, ".install-state.json")));
  assert.ok(existsSync(path.join(installDir, "native", "host.mjs")));
  const unpackedLine = install.stdout.match(/^Load unpacked:\s*(.+)$/m);
  assert.ok(unpackedLine, `install did not print the load-unpacked folder: ${output(install)}`);
  assert.ok(samePath(unpackedLine[1].trim(), extensionDir), `load-unpacked ${unpackedLine[1]} is not ${extensionDir}`);
  const hostCmd = readFileSync(hostCmdPath, "utf8");
  const launcherNode = hostCmd.match(/^"([^"]+)"/m)?.[1] ?? "";
  assert.ok(samePath(launcherNode, portable), `launcher Node ${launcherNode} is not ${portable}`);
  const hostManifest = JSON.parse(readFileSync(path.join(installDir, "host-manifest.json"), "utf8"));
  assert.equal(hostManifest.type, "stdio");
  assert.ok(samePath(hostManifest.path, path.join(installDir, "host.cmd")), `manifest host ${hostManifest.path} is not ${path.join(installDir, "host.cmd")}`);

  const beforeCheck = snapshotTree(localAppData);
  const check = runSetup(releaseRoot, localAppData, ["-Check"]);
  assert.equal(check.status, 0, output(check));
  assert.ok(check.stdout.includes("PASS  extension payload"), output(check));
  assert.doesNotMatch(check.stdout, /\bFAIL\b/);
  assert.equal(snapshotTree(localAppData), beforeCheck, "a read-only check must not change installed user data");
});

test("setup fails closed on a missing local host import", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  rmSync(path.join(releaseRoot, "native", "ipc.mjs"));
  const localAppData = freshTemp("wdr-setup-local-");
  const result = runSetup(releaseRoot, localAppData, ["-Check"]);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+setup/);
  assert.match(result.stdout, /missing local module import '\.\/ipc\.mjs'/);
  assert.equal(existsSync(path.join(localAppData, "presence-hosts", "node.exe")), false);
  assert.equal(existsSync(path.join(localAppData, HOST_DIR)), false);
  assert.equal(existsSync(path.join(localAppData, `${HOST_DIR}-extension`)), false);
});

test("tampered installed runtime fails -Check without running that binary", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = freshTemp("wdr-setup-local-");
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  const portable = path.join(localAppData, "presence-hosts", "node.exe");
  const bytes = readFileSync(portable);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(portable, bytes);
  const beforeCheck = snapshotTree(localAppData);
  const result = runSetup(releaseRoot, localAppData, ["-Check"]);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+node installed/);
  assert.match(result.stdout, /SHA256 mismatch for installed node\.exe/);
  assert.ok(result.stdout.includes(hash));
  assert.equal(snapshotTree(localAppData), beforeCheck, "a failed check must not change installed user data");
});

test("-Check rejects a launcher that names a different Node path", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = freshTemp("wdr-setup-local-");
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  const portable = path.join(localAppData, "presence-hosts", "node.exe");
  const alternate = path.join(freshTemp("wdr-setup-alt-runtime-"), "node.exe");
  copyFileSync(exe, alternate);
  const cmdPath = path.join(localAppData, HOST_DIR, "host.cmd");
  assert.ok(
    existsSync(cmdPath),
    `installer did not create ${cmdPath}; check the ${PACKAGE} install-dir wiring: ${output(install)}`,
  );
  writeFileSync(cmdPath, readFileSync(cmdPath, "utf8").replace(/^"[^"]+"/m, `"${alternate}"`));
  const result = runSetup(releaseRoot, localAppData, ["-Check"]);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+host\.cmd/);
  assert.match(result.stdout, /launcher Node is not the pinned portable runtime/);
});
