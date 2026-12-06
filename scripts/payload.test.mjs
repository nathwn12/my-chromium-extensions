import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  INSTALLERS, NODE_EXE_SHA256, NODE_VERSION, NOT_SHIPPED,
  PACKAGE_SETUP_OVERRIDES, RUNTIME_FILES, normalizeCmdPayload, runtimeFiles,
  shippedFiles, toCrLf, verifyRuntime,
} from "./payload.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCTS = ["audio-normalizer", "slowed-reverb", "presence-suite"];
const NATIVE = ["presence-suite"];

function manifestOf(product) {
  return JSON.parse(readFileSync(join(ROOT, "packages", product, "manifest.json"), "utf8"));
}

function filesUnder(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(full, base, out);
    else out.push(full.slice(base.length + 1).split("\\").join("/"));
  }
  return out;
}

test("every shipped file exists and none is development litter", () => {
  for (const product of PRODUCTS) {
    for (const rel of shippedFiles(product)) {
      const full = join(ROOT, "packages", product, ...rel.split("/"));
      assert.ok(statSync(full).isFile(), product + "/" + rel + " is a file");
      assert.equal(/\.md$/i.test(rel), false, product + "/" + rel + " is not documentation");
      assert.equal(/(^|\/)(test|tests|docs|node_modules)\//.test(rel), false, product + "/" + rel + " is not a test or doc");
    }
  }
});

test("only the active RPC product carries a bundled runtime", () => {
  for (const product of PRODUCTS) {
    assert.deepEqual(runtimeFiles(product), NATIVE.includes(product) ? [...RUNTIME_FILES] : [], product);
  }
});

test("the pinned runtime constants name the verified Node release", () => {
  assert.equal(NODE_VERSION, "26.14.0");
  assert.equal(NODE_EXE_SHA256, "14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623");
  assert.deepEqual(RUNTIME_FILES, ["runtime/LICENSE", "runtime/node.exe"]);
});

test("verifyRuntime accepts valid bytes and rejects a missing or corrupted exe", () => {
  const dir = mkdtempSync(join(tmpdir(), "payload-runtime-"));
  try {
    mkdirSync(join(dir, "runtime"));
    writeFileSync(join(dir, "runtime", "LICENSE"), "fixture license\n");
    const exe = Buffer.from("fixture node exe\n", "utf8");
    const sha = createHash("sha256").update(exe).digest("hex");
    writeFileSync(join(dir, "runtime", "node.exe"), exe);
    assert.equal(verifyRuntime(dir, sha), sha);
    writeFileSync(join(dir, "runtime", "node.exe"), "tampered exe\n");
    assert.throws(() => verifyRuntime(dir, sha), /runtime: node.exe sha256 .* is not /);
    rmSync(join(dir, "runtime", "node.exe"));
    assert.throws(() => verifyRuntime(dir, sha), /runtime: missing runtime\/node\.exe/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new native file cannot silently miss the zip", () => {
  for (const product of NATIVE) {
    const shipped = new Set(shippedFiles(product));
    const skipped = NOT_SHIPPED[product] ?? {};
    for (const rel of filesUnder(join(ROOT, "packages", product, "native"))) {
      const key = "native/" + rel;
      assert.ok(shipped.has(key) || Object.hasOwn(skipped, key), product + "/" + key + " is neither shipped nor explained");
    }
    for (const key of Object.keys(skipped)) {
      assert.ok(statSync(join(ROOT, "packages", product, ...key.split("/"))).isFile(), product + "/" + key + " is explained but does not exist");
    }
    for (const installer of INSTALLERS) {
      assert.ok(shipped.has(installer), product + " ships " + installer);
    }
  }
});

test("only the nativeMessaging products ship host code", () => {
  for (const product of PRODUCTS) {
    const shipsHost = shippedFiles(product).some((rel) => rel.startsWith("native/") || rel.startsWith("scripts/"));
    assert.equal(shipsHost, manifestOf(product).permissions.includes("nativeMessaging"), product);
  }
});

test("the release zip includes the installer module the setup script imports", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(workflow, /zip -r "dist\/\$PRODUCT\.zip" scripts\/install-extension\.mjs/);
  const setup = readFileSync(join(ROOT, "scripts", "setup.ps1"), "utf8");
  assert.match(setup, /\$resolverPath = \[IO\.Path\]::Combine\(\$scriptRoot, 'install-extension\.mjs'\)/);
});

test("a host selftest entrypoint cannot be excluded from the zip", () => {
  assert.ok(shippedFiles("presence-suite").includes("native/selftest.mjs"));
  assert.ok(shippedFiles("presence-suite").includes("native/host.mjs"));
});

test("only presence-suite may ship a diverged setup.ps1", () => {
  const canonical = readFileSync(join(ROOT, "scripts", "setup.ps1"), "utf8");
  const suite = readFileSync(join(ROOT, "packages", "presence-suite", "scripts", "setup.ps1"), "utf8");
  assert.notEqual(suite, canonical);
  assert.ok(suite.includes('"%~dp0..\\presence-hosts\\node.exe"'));
  assert.doesNotMatch(suite, /\$NodeVersion\b/);
  assert.ok(PACKAGE_SETUP_OVERRIDES.has("presence-suite"));
  assert.equal(PACKAGE_SETUP_OVERRIDES.size, 1);
  for (const product of ["crunchy-presence", "youtube-music-presence"]) {
    const shipped = readFileSync(join(ROOT, "packages", product, "scripts", "setup.ps1"), "utf8");
    assert.equal(shipped, canonical, product + " keeps the canonical installer");
  }
});
test("the root setup.cmd is shipped by presence-suite only", () => {
  const suite = shippedFiles("presence-suite");
  assert.ok(suite.includes("setup.cmd"), "presence-suite must ship a ZIP-root launcher");
  assert.ok(suite.includes("scripts/setup.cmd"), "the script-path launcher stays available");
  for (const product of ["slowed-reverb", "audio-normalizer"]) {
    assert.equal(shippedFiles(product).includes("setup.cmd"), false, `${product} must not ship the root launcher`);
  }
});

test("the root setup.cmd is ASCII-only, CRLF, and relative", () => {
  const full = join(ROOT, "packages", "presence-suite", "setup.cmd");
  const bytes = readFileSync(full);
  assert.ok([...bytes].every((byte) => byte < 0x80), "the root launcher must be ASCII-only");
  assert.equal(bytes.includes(Buffer.from("\r\n")), true);
  assert.equal([...bytes].filter((byte) => byte === 10).length, [...bytes].filter((byte, index, all) => byte === 10 && all[index - 1] === 13).length, "every LF must be CRLF");
  const text = bytes.toString("utf8");
  assert.ok(text.includes('powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\setup.ps1" %*'), text);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]/, "no absolute path in the launcher");
  assert.doesNotMatch(text, /nathan/i, "no user name in the launcher");
  assert.match(text, /if defined SETUP_PAUSE \(/);
  assert.match(text, /exit \/b %SETUP_EXIT%/);
});

test("packaging normalizes .cmd payload entries to CRLF", () => {
  assert.equal(toCrLf("a\nb\r\nc\rd"), "a\r\nb\r\nc\r\nd");
  const normalized = normalizeCmdPayload("presence-suite");
  assert.deepEqual(normalized, ["scripts/setup.cmd", "setup.cmd"]);
  for (const product of ["presence-suite", "slowed-reverb", "audio-normalizer"]) {
    for (const rel of shippedFiles(product).filter((entry) => /\.cmd$/i.test(entry))) {
      const bytes = readFileSync(join(ROOT, "packages", product, ...rel.split("/")));
      const lf = [...bytes].filter((byte) => byte === 10).length;
      const crlf = [...bytes].filter((byte, index, all) => byte === 10 && all[index - 1] === 13).length;
      assert.ok(lf > 0 && lf === crlf, `${product}/${rel} must carry CRLF line endings`);
    }
  }
});
test("the release workflow zips the derived payload, not a retyped list", () => {
  const rows = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8").split("\n");
  for (const product of PRODUCTS) {
    const zipIndex = rows.findIndex((row) => row.includes("dist/" + product + ".zip") && row.includes("zip -r"));
    assert.ok(zipIndex >= 0, product + " has a zip line");
    const block = rows.slice(Math.max(0, zipIndex - 2), zipIndex + 1).join("\n");
    assert.ok(
      block.includes("payload.mjs " + product),
      product + " derives its file list from scripts/payload.mjs",
    );
    assert.ok(
      rows[zipIndex].includes('"${files[@]}"'),
      product + " zips the array the payload fills",
    );
    assert.equal(rows[zipIndex].includes("manifest.json"), false, product + " retypes a file list");
  }
});
