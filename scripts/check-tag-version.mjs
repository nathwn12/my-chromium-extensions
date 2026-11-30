#!/usr/bin/env node
// Assert a versioned release tag names the version in the package manifest.
// Usage: node scripts/check-tag-version.mjs <product> <tag> [--root <dir>]
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--root") root = resolve(args[++i] ?? "");
  else if (args[i].startsWith("--")) { console.error(`tag-version: unknown argument ${args[i]}`); process.exit(2); }
  else positional.push(args[i]);
}
const [product, tag] = positional;
if (!product || !tag) {
  console.error("usage: node scripts/check-tag-version.mjs <product> <tag> [--root <dir>]");
  process.exit(2);
}
const manifestRel = `packages/${product}/manifest.json`;
let manifest;
try { manifest = JSON.parse(readFileSync(join(root, ...manifestRel.split("/")), "utf8")); }
catch (error) { console.error(`tag-version: cannot read ${manifestRel}: ${error.message}`); process.exit(1); }
if (tag === product) {
  console.log(`tag-version: stable tag ${product}; no version assertion`);
  process.exit(0);
}
const version = tag.startsWith(`${product}@`) ? tag.slice(product.length + 1) : null;
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`tag-version: ${tag} is not ${product}@x.y.z`);
  process.exit(1);
}
if (manifest.version !== version) {
  console.error(`tag-version: tag ${tag} names version ${version} but ${manifestRel} version is ${manifest.version}; refusing to release a mismatched tag`);
  process.exit(1);
}
console.log(`tag-version: ${tag} matches ${manifestRel} version ${version}`);
