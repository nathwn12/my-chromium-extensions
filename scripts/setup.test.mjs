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
  realpathSync,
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
import {
  HOST_NAME,
  REGISTRY_ROOTS,
  installHost,
} from "../packages/presence-suite/scripts/install-host.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// presence-suite owns a diverged setup.ps1 with the ASCII-only launcher.
const SETUP = path.join(ROOT, "packages", "presence-suite", "scripts", "setup.ps1");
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

function copyTree(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else copyFileSync(from, to);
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
    const source = name === "setup.ps1" ? SETUP : path.join(ROOT, "scripts", name);
    copyFileSync(source, path.join(scriptsDir, name));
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

// Windows may return either the long path or its 8.3 alias for one directory.
// Compare identity, not spelling: canonicalize existing paths, then compare
// case-insensitively. Missing paths fall back to a resolved lexical compare.
export function samePath(a, b) {
  const canonical = (value) => {
    if (existsSync(value)) {
      try { return realpathSync.native(value); } catch { /* native miss */ }
      try { return realpathSync(value); } catch { /* fallback miss */ }
    }
    return path.resolve(value);
  };
  return canonical(a).toLowerCase() === canonical(b).toLowerCase();
}

function checkStableExtension(localAppData) {
  const dir = path.join(localAppData, `${HOST_DIR}-extension`);
  const statePath = path.join(dir, ".install-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.format, 1);
  assert.equal(state.package, "presence-suite");
  assert.equal(state.installDir, `${HOST_DIR}-extension`);
  const recorded = Object.keys(state.files ?? {}).sort();
  const actual = [];
  const walk = (dirPath) => {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name !== ".install-state.json") {
        actual.push(path.relative(dir, full).split(path.sep).join("/"));
      }
    }
  };
  walk(dir);
  assert.deepEqual(actual.sort(), recorded, "the stable extension file set changed");
  for (const rel of recorded) {
    assert.equal(
      sha256File(path.join(dir, ...rel.split("/"))),
      state.files[rel],
      `stable extension payload ${rel} changed`,
    );
  }
  return { ok: true, dir, files: recorded.length };
}

async function checkStableHost(localAppData) {
  const manifest = path.join(localAppData, HOST_DIR, "host-manifest.json");
  const result = await installHost({
    check: true,
    localAppData,
    exec: async (args) => (args[0] === "query" ? { stdout: `${manifest}\n` } : { stdout: "" }),
  });
  for (const name of ["host.cmd", "stable Node", "host.cmd self-contained"]) {
    assert.equal(result.checks.find((check) => check.name === name)?.ok, true, `${name}: ${JSON.stringify(result.checks)}`);
  }
  // The product compares manifest paths as raw strings; assert the same
  // identity here with a form-insensitive comparison instead.
  const written = JSON.parse(readFileSync(result.paths.manifest, "utf8"));
  assert.ok(samePath(written.path, result.paths.cmd), `${written.path} is not ${result.paths.cmd}`);
  const payloads = result.checks.filter((check) => check.name.startsWith("payload "));
  assert.ok(payloads.length > 0 && payloads.every((check) => check.ok), JSON.stringify(result.checks));
  return result;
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
  assert.equal(/[^\x00-\x7F]/.test(hostCmd), false, "launcher must be ASCII-only");
  assert.ok(hostCmd.includes('"%~dp0..\\presence-hosts\\node.exe"'), hostCmd);
  assert.ok(hostCmd.includes('"%~dp0native\\host.mjs"'), hostCmd);
  assert.doesNotMatch(hostCmd, /[A-Za-z]:[\\/]/, "launcher must not embed an absolute path");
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
test("setup.ps1 no longer declares a dead NodeVersion parameter", () => {
  const source = readFileSync(SETUP, "utf8");
  assert.doesNotMatch(source, /\$NodeVersion\b/, "the pinned runtime hash is the only version source");
});

test("setup writes an ASCII-only launcher when the path has spaces", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = path.join(freshTemp("wdr setup local "), "Local AppData");
  mkdirSync(localAppData, { recursive: true });
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  const cmd = readFileSync(path.join(localAppData, HOST_DIR, "host.cmd"));
  assert.equal([...cmd].every((byte) => byte < 0x80), true, "host.cmd must be ASCII-only");
  const text = cmd.toString("utf8");
  assert.match(text, /"%~dp0\.\.\\presence-hosts\\node\.exe" "%~dp0native\\host\.mjs" %\*/);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]/, "no absolute path in the launcher");
  assert.equal(existsSync(path.join(localAppData, "presence-hosts", "node.exe")), true);
});

test("setup installs and checks cleanly under a non-ASCII LOCALAPPDATA", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = path.join(freshTemp("wdr-setup-local-"), "Ünicode ÀppData");
  mkdirSync(localAppData, { recursive: true });
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  const cmd = readFileSync(path.join(localAppData, HOST_DIR, "host.cmd"));
  assert.equal([...cmd].every((byte) => byte < 0x80), true, "host.cmd must be ASCII-only");
  assert.match(cmd.toString("utf8"), /"%~dp0\.\.\\presence-hosts\\node\.exe" "%~dp0native\\host\.mjs" %\*/);
  const check = runSetup(releaseRoot, localAppData, ["-Check"]);
  assert.equal(check.status, 0, output(check));
  assert.doesNotMatch(check.stdout, /\bFAIL\b/);
});

test("cmd.exe resolves the ASCII launcher under a non-ASCII path", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = path.join(freshTemp("wdr-setup-local-"), "Café Apps");
  mkdirSync(localAppData, { recursive: true });
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  const hostDir = path.join(localAppData, HOST_DIR);
  const probe = path.join(hostDir, "probe.cmd");
  writeFileSync(probe, "@echo off\r\nchcp 65001 >nul\r\nfor %%P in (\"%~dp0..\\presence-hosts\\node.exe\") do echo NODE=%%~fP\r\nfor %%P in (\"%~dp0native\\host.mjs\") do echo SCRIPT=%%~fP\r\n");
  const run = spawnSync("cmd.exe", ["/d", "/c", probe], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  assert.equal(run.status, 0, output(run));
  assert.ok(
    run.stdout.includes(`NODE=${path.join(localAppData, "presence-hosts", "node.exe")}`),
    `${output(run)} expected ${path.join(localAppData, "presence-hosts", "node.exe")}`,
  );
  assert.ok(
    run.stdout.includes(`SCRIPT=${path.join(hostDir, "native", "host.mjs")}`),
    output(run),
  );
});
test("root launcher reaches scripts/setup.ps1 from a path with spaces and forwards -LocalAppData -Check -SkipRegistry", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const spacedRoot = path.join(freshTemp("wdr-setup root "), "Presence Suite Release");
  mkdirSync(spacedRoot, { recursive: true });
  copyTree(releaseRoot, spacedRoot);
  const launcher = path.join(spacedRoot, "setup.cmd");
  const localAppData = freshTemp("wdr-root-launcher-local-");
  const runCmd = (extra) => spawnSync("cmd.exe", ["/d", "/c", launcher, "-LocalAppData", localAppData, "-SkipRegistry", ...extra], {
    encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  });

  assert.ok(existsSync(launcher), `missing ZIP-root launcher: ${launcher}`);
  const install = runCmd([]);
  assert.equal(install.status, 0, output(install));
  assert.match(install.stdout, /PASS\s+node portable/, output(install));

  const check = runCmd(["-Check"]);
  assert.equal(check.status, 0, output(check));
  assert.match(check.stdout, /PASS\s+node bundle/, output(check));
  assert.match(check.stdout, /PASS\s+host\.cmd/, output(check));
  assert.match(check.stdout, /SKIP\s+register Chrome/, "arguments were not forwarded");
});

test("root launcher propagates a failing setup.ps1 exit code", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const spacedRoot = path.join(freshTemp("wdr-setup root "), "Presence Suite Release");
  mkdirSync(spacedRoot, { recursive: true });
  copyTree(releaseRoot, spacedRoot);
  const localAppData = freshTemp("wdr-root-launcher-local-");
  const launcher = path.join(spacedRoot, "setup.cmd");
  const install = spawnSync("cmd.exe", ["/d", "/c", launcher, "-LocalAppData", localAppData, "-SkipRegistry"], {
    encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(install.status, 0, output(install));

  const runtime = path.join(spacedRoot, "runtime", "node.exe");
  const bytes = readFileSync(runtime);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(runtime, bytes);

  const run = spawnSync("cmd.exe", ["/d", "/c", launcher, "-LocalAppData", localAppData, "-SkipRegistry", "-Check"], {
    encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(run.status, 1, output(run));
  assert.match(run.stdout, /FAIL\s+node bundle/, output(run));
  assert.match(run.stdout, /SHA256 mismatch for bundled node\.exe/, output(run));
});
test("samePath treats a Windows 8.3 short path as the long path", (t) => {
  if (process.platform !== "win32") return t.skip("8.3 names are Windows-specific");
  const dir = freshTemp("wdr-shortname-");
  const probeScript = path.join(dir, "short.cmd");
  writeFileSync(probeScript, "@echo off\r\nfor %%I in (\"%~1\") do @echo %%~sI\r\n");
  const probe = spawnSync("cmd.exe", ["/d", "/c", probeScript, dir], {
    encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  assert.equal(probe.status, 0, output(probe));
  const short = probe.stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() ?? "";
  if (!short || short.toLowerCase() === dir.toLowerCase()) {
    assert.equal(samePath(dir, path.resolve(dir)), true, "resolve fallback must still compare equal");
    assert.equal(samePath(dir.toUpperCase(), dir.toLowerCase()), true, "case-insensitive fallback");
    return t.skip("8.3 short names are disabled on this volume");
  }
  assert.equal(samePath(dir, short), true, `${dir} != ${short}`);
  assert.equal(samePath(short, dir), true, `${short} != ${dir}`);
});
test("scenario 1: install from Downloads, move the source to another drive, stable host and extension still check", async (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  if (!existsSync("Q:\\")) return t.skip("Q: drive is not mounted on this host");
  const releaseRoot = makeRelease(exe);
  const downloadsRoot = path.join(freshTemp("wdr-downloads-"), "Downloads");
  copyTree(releaseRoot, downloadsRoot);
  const localAppData = freshTemp("wdr-setup-local-");
  const install = runSetup(downloadsRoot, localAppData);
  assert.equal(install.status, 0, output(install));

  const movedRoot = mkdtempSync(path.join("Q:\\", "psi-acceptance-"));
  tempRoots.push(movedRoot);
  copyTree(downloadsRoot, movedRoot);
  rmSync(downloadsRoot, { recursive: true, force: true });

  const check = runSetup(movedRoot, localAppData, ["-Check"]);
  assert.equal(check.status, 0, output(check));
  assert.doesNotMatch(check.stdout, /\bFAIL\b/);
  const host = await checkStableHost(localAppData);
  assert.equal(host.extensionId.length, 32);
  const extension = checkStableExtension(localAppData);
  assert.equal(extension.ok, true);
  assert.equal(existsSync(path.join(localAppData, "presence-hosts", "node.exe")), true);
  assert.equal(readFileSync(path.join(localAppData, HOST_DIR, "native", "host.mjs"), "utf8").length > 0, true);
});

test("scenario 2: reinstall is idempotent with one host per browser and no duplicate registration", async (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = freshTemp("wdr-setup-local-");
  const first = runSetup(releaseRoot, localAppData);
  assert.equal(first.status, 0, output(first));
  const manifestPath = path.join(localAppData, HOST_DIR, "host-manifest.json");
  const before = JSON.parse(readFileSync(manifestPath, "utf8"));
  const nodePath = path.join(localAppData, "presence-hosts", "node.exe");
  const nodeHash = sha256File(nodePath);
  const extensionBefore = checkStableExtension(localAppData);

  const second = runSetup(releaseRoot, localAppData);
  assert.equal(second.status, 0, output(second));
  const after = JSON.parse(readFileSync(manifestPath, "utf8"));
  const { path: beforePath, ...beforeFields } = before;
  const { path: afterPath, ...afterFields } = after;
  assert.deepEqual(afterFields, beforeFields, "reinstall changed the host manifest");
  assert.equal(after.name, HOST_NAME);
  assert.ok(samePath(after.path, path.join(localAppData, HOST_DIR, "host.cmd")), `${after.path} is not ${path.join(localAppData, HOST_DIR, "host.cmd")}`);
  assert.ok(samePath(beforePath, afterPath));
  assert.equal(new Set(after.allowed_origins).size, 1);
  assert.equal(after.allowed_origins[0], before.allowed_origins[0], "extension id changed");
  assert.match(after.allowed_origins[0], /^chrome-extension:\/\/[a-p]{32}\/$/);
  assert.equal(sha256File(nodePath), nodeHash, "reinstall changed the shared runtime");
  const extensionAfter = checkStableExtension(localAppData);
  assert.equal(extensionAfter.ok, extensionBefore.ok, "reinstall changed the stable extension copy");
  assert.equal(extensionAfter.files, extensionBefore.files, "reinstall changed the extension file count");
  assert.ok(samePath(extensionAfter.dir, extensionBefore.dir));
  assert.equal(readdirSync(localAppData).filter((name) => name === HOST_DIR).length, 1);
  assert.equal(readdirSync(localAppData).filter((name) => name === `${HOST_DIR}-extension`).length, 1);

  const calls = [];
  const exec = async (args) => {
    calls.push(args.slice());
    return args[0] === "query" ? { stdout: `${manifestPath}\n` } : { stdout: "" };
  };
  await installHost({ localAppData, nodeSource: exe, exec });
  await installHost({ localAppData, nodeSource: exe, exec });
  const adds = calls.filter((call) => call[0] === "add");
  assert.equal(adds.length, 6, "two installs wrote an unexpected number of registrations");
  const keys = [...new Set(adds.map((call) => call[1]))];
  assert.equal(keys.length, 3, "browser keys were duplicated");
  for (const root of REGISTRY_ROOTS) assert.ok(keys.includes(`${root.key}\\${HOST_NAME}`));
  assert.equal(new Set(adds.map((call) => call.at(-1))).size, 1, "registry values disagree on the host manifest");
});

test("scenario 2: setup refuses to replace a foreign extension dir without an install-state marker", (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = freshTemp("wdr-setup-local-");
  const extensionDir = path.join(localAppData, `${HOST_DIR}-extension`);
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(path.join(extensionDir, "keep.txt"), "foreign data\n");

  const result = runSetup(releaseRoot, localAppData);
  assert.equal(result.status, 1, output(result));
  assert.match(result.stdout, /FAIL\s+extension payload/);
  assert.match(result.stdout, /refusing to replace/);
  assert.equal(readFileSync(path.join(extensionDir, "keep.txt"), "utf8"), "foreign data\n");
});

test("scenario 3: deleting the source folder leaves the stable host and extension working", async (t) => {
  const { hash } = productionPin();
  const exe = fixtureExecutable(t, hash);
  if (!exe) return;
  const releaseRoot = makeRelease(exe);
  const localAppData = freshTemp("wdr-setup-local-");
  const install = runSetup(releaseRoot, localAppData);
  assert.equal(install.status, 0, output(install));
  rmSync(releaseRoot, { recursive: true, force: true });

  const host = await checkStableHost(localAppData);
  assert.equal(host.extensionId.length, 32);
  const extension = checkStableExtension(localAppData);
  assert.equal(extension.ok, true);
  assert.equal(existsSync(path.join(localAppData, "presence-hosts", "node.exe")), true);
  assert.equal(existsSync(path.join(localAppData, HOST_DIR, "host-manifest.json")), true);
});
