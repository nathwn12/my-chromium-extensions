import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bodyPaths, verifyRuntimeExeHash, zipEntryBuffer } from "./check-release-asset.mjs";
import { PRODUCTS, releaseBody, requiresNativeHost } from "./release-body.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRESENCE = ["crunchy-presence", "youtube-music-presence"];
const INSTALL =
  "**Install:** download the zip, unzip it anywhere, then Load unpacked the folder containing `manifest.json` in `chrome://extensions` with Developer mode on.";
const HOST =
  "**Native host:** double-click `scripts/setup.cmd` in the unzipped folder once; it uses the bundled Windows x64 Node runtime, so no Node install is needed, registers the host for Discord and prints the folder to load unpacked.";
const ALTERNATIVE =
  "**Manual alternative:** run `node scripts/install-host.mjs` from the unzipped folder if you already have Node 22 or newer and only want to register the host.";
const FOOTER = "This release is replaced in place on every update - the link never changes.";

function manifestFor(product) {
  return JSON.parse(readFileSync(join(ROOT, "packages", product, "manifest.json"), "utf8"));
}

function changelogFor(product) {
  return readFileSync(join(ROOT, "packages", product, "CHANGELOG.md"), "utf8").split(/\r?\n/);
}

// The released section as blocks of text: a bullet plus its wrapped lines.
function sectionsOf(product) {
  const lines = changelogFor(product);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const heading = /^## \[([^\]]+)\]/.exec(line);
    if (heading) {
      current = { version: heading[1], blocks: [] };
      sections.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("- ")) current.blocks.push(line.slice(2).trim());
    else if (line.trim() === "") current.blocks.push(null);
    else if (current.blocks.length > 0 && current.blocks.at(-1) !== null) {
      current.blocks[current.blocks.length - 1] += " " + line.trim();
    }
  }
  for (const section of sections) {
    const blocks = [];
    let open = null;
    for (const block of section.blocks) {
      if (block === null) { if (open !== null) blocks.push(open); open = null; continue; }
      if (open !== null) blocks.push(open);
      open = block;
    }
    if (open !== null) blocks.push(open);
    section.blocks = blocks;
  }
  return sections;
}

function expectedFor(product) {
  const manifest = manifestFor(product);
  const released = sectionsOf(product).find((section) => section.version === manifest.version);
  const lines = [manifest.description, "", `**Version:** ${manifest.version}`];
  const changes = released ? released.blocks : [];
  if (changes.length > 0) lines.push("", "**What changed**", ...changes.map((change) => `- ${change}`));
  lines.push("", INSTALL);
  if (manifest.permissions.includes("nativeMessaging")) lines.push(HOST, ALTERNATIVE);
  const chrome = typeof manifest.minimum_chrome_version === "string"
    ? `${manifest.minimum_chrome_version} or newer`
    : "any recent version";
  const needs = [`Chrome, Edge or Brave ${chrome}`];
  if (manifest.permissions.includes("nativeMessaging")) needs.push("Windows 10 or 11", "Discord desktop running and signed in");
  lines.push(`**Needs:** ${needs.join("; ")}.`);
  lines.push(`**Source:** \`packages/${product}\` in this repository. See \`packages/${product}/CHANGELOG.md\` for the full history.`);
  lines.push("", FOOTER);
  return lines.join("\n");
}

test("all five products get the exact documented byte shape", () => {
  assert.deepEqual(
    [...PRODUCTS].sort(),
    [...PRESENCE, "audio-normalizer", "slowed-reverb", "presence-suite"].sort()
  );
  for (const product of PRODUCTS) {
    assert.equal(releaseBody(product), expectedFor(product), product);
  }
});

test("every bullet of the released changelog appears whole in the body", () => {
  for (const product of PRODUCTS) {
    const manifest = manifestFor(product);
    const released = sectionsOf(product).find((section) => section.version === manifest.version);
    if (!released || released.blocks.length === 0) continue;
    const body = releaseBody(product);
    for (const change of released.blocks) {
      assert.ok(body.includes(change), `${product}: bullet is truncated or dropped: ${change.slice(0, 60)}`);
    }
  }
});

test("the body never leaks an older release's bullets", () => {
  for (const product of PRODUCTS) {
    const manifest = manifestFor(product);
    const sections = sectionsOf(product);
    const older = sections.filter((section) => section.version !== manifest.version && section.version !== "Unreleased");
    const body = releaseBody(product);
    for (const section of older) {
      for (const change of section.blocks) {
        if (change.length < 40) continue;
        assert.equal(body.includes(change), false, `${product}: body leaks a ${section.version} entry`);
      }
    }
  }
});

test("the body states the manifest's own requirements, never a retyped one", () => {
  for (const product of PRODUCTS) {
    const manifest = manifestFor(product);
    const body = releaseBody(product);
    const needs = /^\*\*Needs:\*\* (.+)$/m.exec(body);
    assert.ok(needs, `${product} has a needs line`);
    if (typeof manifest.minimum_chrome_version === "string") {
      assert.ok(needs[1].includes(manifest.minimum_chrome_version), `${product} names its minimum_chrome_version`);
    }
    assert.equal(needs[1].includes("Windows"), manifest.permissions.includes("nativeMessaging"), product);
  }
});

test("every release body states replacement in place, exactly once and last", () => {
  for (const product of PRODUCTS) {
    const body = releaseBody(product);
    assert.equal(body, expectedFor(product), product + " keeps the documented byte shape");
    assert.equal(body.split(FOOTER).length - 1, 1, product + " states it once");
    assert.equal(body.endsWith(FOOTER), true, product + " ends with it");
  }
  const script = join(ROOT, "scripts", "release-body.mjs");
  const extra = spawnSync(process.execPath, [script, "presence-suite", "presence-suite@1.0.0"], { encoding: "utf8" });
  assert.equal(extra.status, 1, "a second argument is refused now that one release per product exists");
  assert.match(extra.stderr, /usage: node scripts\/release-body\.mjs <product>/);
});

test("exactly the three nativeMessaging products carry the native host line", () => {
  const withHost = PRODUCTS.filter((product) => releaseBody(product).includes(HOST));
  assert.deepEqual(withHost.sort(), [...PRESENCE, "presence-suite"].sort());
  for (const product of PRODUCTS) {
    assert.equal(
      requiresNativeHost(product),
      manifestFor(product).permissions.includes("nativeMessaging"),
      `${product} derives the host line from nativeMessaging`
    );
    assert.equal(releaseBody(product).includes(HOST), requiresNativeHost(product), product);
  }
});

test("exactly the three RPC products name the package-local setup.cmd", () => {
  const withSetup = PRODUCTS.filter((product) => releaseBody(product).includes("`scripts/setup.cmd`"));
  assert.deepEqual(withSetup.sort(), [...PRESENCE, "presence-suite"].sort());
  for (const product of PRODUCTS) {
    const native = manifestFor(product).permissions.includes("nativeMessaging");
    assert.equal(releaseBody(product).includes("`scripts/setup.cmd`"), native, product);
    assert.equal(releaseBody(product).includes("`node scripts/install-host.mjs`"), native, product);
  }
});

test("the version line equals the manifest version and is never a literal", () => {
  const source = readFileSync(join(ROOT, "scripts", "release-body.mjs"), "utf8");
  for (const product of PRODUCTS) {
    const match = /^\*\*Version:\*\* (.+)$/m.exec(releaseBody(product));
    assert.ok(match, `${product} has a version line`);
    assert.equal(match[1], manifestFor(product).version, product);
    assert.equal(source.includes(manifestFor(product).version), false, `${product} version is hardcoded`);
  }
});

test("the body has no trailing blank line", () => {
  for (const product of PRODUCTS) {
    const body = releaseBody(product);
    assert.equal(body.endsWith("\n"), false, product);
    assert.equal(body.includes("\n\n\n"), false, product);
  }
});

test("presence-suite is supported with its real body and required install files", () => {
  assert.ok(PRODUCTS.includes("presence-suite"), "presence-suite must be a supported product");
  const manifest = manifestFor("presence-suite");
  const body = releaseBody("presence-suite");
  assert.equal(body, expectedFor("presence-suite"), "byte shape derives from the real manifest");
  assert.ok(body.startsWith(manifest.description), "body opens with the package's real description");
  assert.ok(body.includes(`**Version:** ${manifest.version}`), "version comes from the manifest");
  assert.ok(body.includes(HOST), "nativeMessaging presence-suite requires the native host line");
  assert.ok(body.includes("`manifest.json`"), "body names manifest.json as an install file");
  assert.ok(body.includes("`node scripts/install-host.mjs`"), "body names the host installer as an install file");
  assert.ok(body.includes("`scripts/setup.cmd`"), "body names the package-local offline installer");
});

test("the CLI prints the body verbatim and exits 1 for an unknown product", () => {
  const script = join(ROOT, "scripts", "release-body.mjs");
  for (const product of PRODUCTS) {
    const result = spawnSync(process.execPath, [script, product], { encoding: "utf8" });
    assert.equal(result.status, 0, `${product}: ${result.stderr}`);
    assert.equal(result.stdout, releaseBody(product), product);
    assert.equal(result.stdout.endsWith("\n\n"), false, product);
  }
  const unknown = spawnSync(process.execPath, [script, "not-a-product"], { encoding: "utf8" });
  assert.equal(unknown.status, 1);
});

function crc32(buf) {
  let crc = -1;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
}

// A stored-entry zip is enough for the entry-name readers; no host zip tool needed.
function storedZip(files) {
  const entries = Object.entries(files);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const sum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt16LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

function checkAsset(zip, product) {
  return spawnSync(
    process.execPath,
    [join(ROOT, "scripts", "check-release-asset.mjs"), "--zip", zip, "--product", product],
    { encoding: "utf8" }
  );
}

test("only directory-rooted or shipped-type tokens are asserted as zip paths", () => {
  const prose = bodyPaths("suffix such as `co.uk` in `chrome://extensions`, plus `manifest.json`.");
  assert.deepEqual([...prose], ["manifest.json"], "a public suffix and a URL are not zip entries");
  assert.equal(prose.has("co.uk"), false);

  const mixed = bodyPaths("use `missing/file.js`, `icons/logo.svg` and `1.4.1` and `notes.txt`.");
  assert.deepEqual([...mixed].sort(), ["icons/logo.svg", "missing/file.js", "notes.txt"]);

  const audio = bodyPaths(releaseBody("audio-normalizer"));
  assert.equal(audio.has("co.uk"), false, "the released bullet names co.uk as prose");
  assert.deepEqual([...audio].sort(), ["manifest.json"]);
});

test("the asset check keeps prose out of paths and fails a missing native path", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-check-"));
  try {
    const good = join(dir, "audio-normalizer.zip");
    writeFileSync(good, storedZip({ "manifest.json": JSON.stringify({ version: "5.9.1" }) }));
    const passed = checkAsset(good, "audio-normalizer");
    assert.equal(passed.status, 0, `${passed.stdout}${passed.stderr}`);
    assert.equal(passed.stdout.includes("co.uk"), false, passed.stdout);
    assert.match(passed.stdout, /^OK manifest\.json$/m, passed.stdout);

    const incomplete = join(dir, "crunchy-presence.zip");
    writeFileSync(incomplete, storedZip({ "manifest.json": JSON.stringify({ version: "1.3.1" }) }));
    const failed = checkAsset(incomplete, "crunchy-presence");
    assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);
    assert.match(failed.stdout, /^MISSING scripts\/install-host\.mjs$/m, failed.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a native zip without runtime files fails the asset check", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-runtime-"));
  try {
    const hostOnly = join(dir, "crunchy-presence-host.zip");
    writeFileSync(hostOnly, storedZip({
      "manifest.json": JSON.stringify({ version: "1.3.1" }),
      "scripts/install-host.mjs": "// host installer\n",
    }));
    const result = checkAsset(hostOnly, "crunchy-presence");
    assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^OK scripts\/install-host\.mjs$/m, result.stdout);
    assert.match(result.stdout, /^MISSING runtime\/LICENSE$/m, result.stdout);
    assert.match(result.stdout, /^MISSING runtime\/node\.exe$/m, result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the runtime hash seam reads the exact bytes and rejects a corrupted exe", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-runtime-hash-"));
  try {
    const fixture = Buffer.from("fixture node exe bytes\n", "utf8");
    const fixtureSha = createHash("sha256").update(fixture).digest("hex");
    const zip = join(dir, "crunchy-presence.zip");
    writeFileSync(zip, storedZip({
      "manifest.json": JSON.stringify({ version: "1.3.1" }),
      "scripts/install-host.mjs": "// host installer\n",
      "runtime/LICENSE": "fixture license\n",
      "runtime/node.exe": fixture,
    }));
    assert.deepEqual(zipEntryBuffer(zip, "runtime/node.exe"), fixture, "the exact entry bytes are read back");
    assert.equal(verifyRuntimeExeHash(zip, fixtureSha), fixtureSha, "a supplied hash verifies valid runtime bytes");
    assert.throws(
      () => verifyRuntimeExeHash(zip),
      /runtime\/node\.exe sha256 .* is not /,
      "the pinned real hash is never weakened by the fixture seam"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-native products never require runtime files in the asset check", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-non-native-"));
  try {
    for (const product of ["audio-normalizer", "slowed-reverb"]) {
      const zip = join(dir, product + ".zip");
      writeFileSync(zip, storedZip({ "manifest.json": JSON.stringify({ version: "1.0.0" }) }));
      const result = checkAsset(zip, product);
      assert.equal(result.status, 0, `${product}: ${result.stdout}${result.stderr}`);
      assert.equal(result.stdout.includes("runtime/"), false, product + " never checks runtime");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the asset check requires setup.cmd only for native products", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-setup-"));
  try {
    const missing = join(dir, "crunchy-presence.zip");
    writeFileSync(missing, storedZip({
      "manifest.json": JSON.stringify({ version: "1.3.1" }),
      "scripts/install-host.mjs": "// host installer\n",
    }));
    const failed = checkAsset(missing, "crunchy-presence");
    assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);
    assert.match(failed.stdout, /^MISSING scripts\/setup\.cmd$/m, failed.stdout);

    const withSetup = join(dir, "presence-suite.zip");
    writeFileSync(withSetup, storedZip({
      "manifest.json": JSON.stringify({ version: "1.0.0" }),
      "scripts/install-host.mjs": "// host installer\n",
      "scripts/setup.cmd": "@echo off\r\n",
    }));
    const reported = checkAsset(withSetup, "presence-suite");
    assert.equal(reported.status, 1, `${reported.stdout}${reported.stderr}`);
    assert.match(reported.stdout, /^OK scripts\/setup\.cmd$/m, reported.stdout);
    assert.equal(reported.stdout.includes("MISSING scripts/setup.cmd"), false, reported.stdout);
    assert.match(reported.stdout, /^MISSING runtime\/node\.exe$/m, reported.stdout);

    const audio = join(dir, "audio-normalizer.zip");
    writeFileSync(audio, storedZip({ "manifest.json": JSON.stringify({ version: "1.0.0" }) }));
    const passed = checkAsset(audio, "audio-normalizer");
    assert.equal(passed.status, 0, `${passed.stdout}${passed.stderr}`);
    assert.equal(passed.stdout.includes("setup.cmd"), false, passed.stdout);
    assert.equal(passed.stdout.includes("setup.ps1"), false, passed.stdout);
    assert.equal(passed.stdout.includes("install-extension.mjs"), false, passed.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const RPC = ["crunchy-presence", "youtube-music-presence", "presence-suite"];
const SETUP_ENTRYPOINTS = ["scripts/setup.cmd", "scripts/setup.ps1", "scripts/install-extension.mjs"];

function rpcFiles() {
  return {
    "manifest.json": JSON.stringify({ version: "1.3.1" }),
    "scripts/install-host.mjs": "// host installer\n",
    "scripts/setup.cmd": "@echo off\r\n",
    "scripts/setup.ps1": "# setup\n",
    "scripts/install-extension.mjs": "// repo installer\n",
    "runtime/LICENSE": "fixture license\n",
    "runtime/node.exe": Buffer.from("fixture node exe bytes\n", "utf8"),
  };
}

function outputLines(result) {
  return result.stdout.split(/\r?\n/);
}

test("each RPC zip requires all three setup entrypoints independent of prose", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-entrypoints-"));
  try {
    for (const product of RPC) {
      const named = bodyPaths(releaseBody(product));
      assert.equal(named.has("scripts/setup.cmd"), true, product + " names setup.cmd in prose");
      assert.equal(named.has("scripts/setup.ps1"), false, product + " does not name setup.ps1 in prose");
      assert.equal(named.has("scripts/install-extension.mjs"), false, product + " does not name install-extension.mjs in prose");
      for (const missing of SETUP_ENTRYPOINTS) {
        const files = rpcFiles();
        delete files[missing];
        const zip = join(dir, product + "-" + missing.replace(/[^a-z0-9]+/gi, "-") + ".zip");
        writeFileSync(zip, storedZip(files));
        const result = checkAsset(zip, product);
        assert.equal(result.status, 1, product + " without " + missing + ": " + result.stdout + result.stderr);
        assert.equal(outputLines(result).includes("MISSING " + missing), true, result.stdout);
        assert.equal(outputLines(result).includes("OK " + missing), false, result.stdout);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wrong runtime hash fails the asset check with every setup file present", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-bad-hash-"));
  try {
    const zip = join(dir, "crunchy-presence.zip");
    writeFileSync(zip, storedZip(rpcFiles()));
    const result = checkAsset(zip, "crunchy-presence");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.includes("MISSING"), false, result.stdout);
    assert.match(result.stdout, /^BAD runtime\/node\.exe sha256: /m, result.stdout);
    for (const path of SETUP_ENTRYPOINTS) {
      assert.equal(outputLines(result).includes("OK " + path), true, path + ": " + result.stdout);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dotted relative entry name fails closed instead of satisfying a canonical path", () => {
  const dir = mkdtempSync(join(tmpdir(), "asset-dotted-name-"));
  try {
    const files = rpcFiles();
    files["./runtime/node.exe"] = files["runtime/node.exe"];
    delete files["runtime/node.exe"];
    const zip = join(dir, "crunchy-presence.zip");
    writeFileSync(zip, storedZip(files));
    const result = checkAsset(zip, "crunchy-presence");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /suspicious zip entry name/);
    assert.equal(result.stdout.includes("OK runtime/node.exe sha256"), false, result.stdout);
    assert.throws(() => zipEntryBuffer(zip, "./runtime/node.exe"), /suspicious zip entry name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
