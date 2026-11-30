import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PRODUCTS, releaseBody, requiresNativeHost } from "./release-body.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRESENCE = ["crunchy-presence", "youtube-music-presence"];
const INSTALL =
  "**Install:** download the zip, unzip it anywhere, then Load unpacked the folder containing `manifest.json` in `chrome://extensions` with Developer mode on.";
const HOST =
  "**Native host:** run `node scripts/install-host.mjs` once from the unzipped folder to register the host for Discord.";
const FOOTER = "This release is replaced in place on every update - the link never changes.";
const VERSIONED_FOOTER =
  "This versioned release stays as published - the tag never moves; newer versions appear as separate releases.";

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
  if (manifest.permissions.includes("nativeMessaging")) lines.push(HOST);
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

test("legacy name-only releases keep the replacement-in-place sentence", () => {
  for (const product of PRODUCTS) {
    const body = releaseBody(product, product);
    assert.equal(body, expectedFor(product), product + " legacy tag keeps the documented byte shape");
    assert.ok(body.includes(FOOTER), product + " legacy body still claims replacement in place");
    assert.equal(body.includes(VERSIONED_FOOTER), false, product + " legacy body has no versioned footer");
  }
});

test("versioned releases do not claim replacement in place", () => {
  for (const product of PRODUCTS) {
    const version = manifestFor(product).version;
    const tag = product + "@" + version;
    const body = releaseBody(product, tag);
    assert.equal(body.includes(FOOTER), false, product + " versioned body drops the legacy sentence");
    assert.ok(body.includes(VERSIONED_FOOTER), product + " versioned body states immutability");
    assert.ok(body.includes("**Version:** " + version), product + " version line still derives from the manifest");
    assert.equal(body.endsWith(VERSIONED_FOOTER), true, product + " versioned footer is last");
  }
});

test("a foreign tag is refused instead of silently changing the footer", () => {
  assert.throws(() => releaseBody("presence-suite", "audio-normalizer@1.0.0"), /does not belong to presence-suite/);
  const script = join(ROOT, "scripts", "release-body.mjs");
  const bad = spawnSync(process.execPath, [script, "presence-suite", "audio-normalizer@1.0.0"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /does not belong to presence-suite/);
});

test("the CLI prints the versioned body verbatim", () => {
  const script = join(ROOT, "scripts", "release-body.mjs");
  for (const product of PRODUCTS) {
    const tag = product + "@" + manifestFor(product).version;
    const result = spawnSync(process.execPath, [script, product, tag], { encoding: "utf8" });
    assert.equal(result.status, 0, product + ": " + result.stderr);
    assert.equal(result.stdout, releaseBody(product, tag), product);
    assert.equal(result.stdout.includes(FOOTER), false, product);
  }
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
  assert.ok(body.includes("\`manifest.json\`"), "body names manifest.json as an install file");
  assert.ok(body.includes("\`node scripts/install-host.mjs\`"), "body names the host installer as an install file");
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
