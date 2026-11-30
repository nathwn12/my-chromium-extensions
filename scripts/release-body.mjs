#!/usr/bin/env node
// Single source of truth for the release notes body.
// Usage: node scripts/release-body.mjs <product> [tag]
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

export const PRODUCTS = [
  "audio-normalizer",
  "slowed-reverb",
  "crunchy-presence",
  "youtube-music-presence",
  "presence-suite",
];

const LEGACY_FOOTER = "This release is replaced in place on every update - the link never changes.";
const VERSIONED_FOOTER =
  "This versioned release stays as published - the tag never moves; newer versions appear as separate releases.";
const BULLET = /^- (.*)$/;

export function manifestOf(product) {
  if (!PRODUCTS.includes(product)) {
    throw new Error(`unknown product ${JSON.stringify(product)}`);
  }
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages", product, "manifest.json"), "utf8"));
  for (const key of ["name", "description", "version"]) {
    if (typeof manifest[key] !== "string" || manifest[key].length === 0) {
      throw new Error(`packages/${product}/manifest.json has no ${key}`);
    }
  }
  return manifest;
}

export function requiresNativeHost(product) {
  const permissions = manifestOf(product).permissions;
  return Array.isArray(permissions) && permissions.includes("nativeMessaging");
}

// The released section of the package changelog: the bullet lines under the
// heading for exactly this version, and nothing from an older release.
export function releasedChanges(product, version = manifestOf(product).version) {
  const text = readFileSync(join(ROOT, "packages", product, "CHANGELOG.md"), "utf8");
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start < 0) return [];
  const changes = [];
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    const bullet = BULLET.exec(line);
    if (bullet) {
      if (current !== null) changes.push(current);
      current = bullet[1].trim();
    } else if (line.trim() === "") {
      if (current !== null) changes.push(current);
      current = null;
    } else if (current !== null) {
      current += ` ${line.trim()}`;
    }
  }
  if (current !== null) changes.push(current);
  return changes;
}

function needsLine(product) {
  const manifest = manifestOf(product);
  const chrome = typeof manifest.minimum_chrome_version === "string"
    ? `${manifest.minimum_chrome_version} or newer`
    : "any recent version";
  const needs = [`Chrome, Edge or Brave ${chrome}`];
  if (requiresNativeHost(product)) {
    needs.push("Windows 10 or 11", "Discord desktop running and signed in");
  }
  return `**Needs:** ${needs.join("; ")}.`;
}

export function releaseBody(product, tag = product) {
  if (tag !== product && !tag.startsWith(`${product}@`)) {
    throw new Error(`release tag ${JSON.stringify(tag)} does not belong to ${product}`);
  }
  const manifest = manifestOf(product);
  const lines = [
    manifest.description,
    "",
    `**Version:** ${manifest.version}`,
  ];
  const changes = releasedChanges(product);
  if (changes.length > 0) {
    lines.push("", "**What changed**", ...changes.map((change) => `- ${change}`));
  }
  lines.push(
    "",
    `**Install:** download the zip, unzip it anywhere, then Load unpacked the folder containing \`manifest.json\` in \`chrome://extensions\` with Developer mode on.`,
  );
  if (requiresNativeHost(product)) {
    lines.push("**Native host:** run \`node scripts/install-host.mjs\` once from the unzipped folder to register the host for Discord.");
  }
  lines.push(needsLine(product));
  lines.push(`**Source:** \`packages/${product}\` in this repository. See \`packages/${product}/CHANGELOG.md\` for the full history.`);
  lines.push("");
  lines.push(tag === product ? LEGACY_FOOTER : VERSIONED_FOOTER);
  return lines.join("\n");
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === SELF;
if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2 || !PRODUCTS.includes(args[0])) {
    console.error("usage: node scripts/release-body.mjs <product> [tag]");
    process.exit(1);
  }
  try {
    // Write verbatim: one body, no trailing newline and therefore no trailing blank line.
    process.stdout.write(releaseBody(args[0], args[1]));
  } catch (error) {
    console.error(`release-body: ${error.message}`);
    process.exit(1);
  }
}
