#!/usr/bin/env node
// Prints the files that ship in one extension's release zip, as one
// space-separated line, relative to the package directory.
//
// Two parts, one source each:
//   payload   what the browser loads  -> resolvePayload() in install-extension.mjs
//   hostFiles what the user runs once -> the native host and its installers
//
// A file under native/ is either shipped or named in NOT_SHIPPED with a reason,
// so a new host file cannot silently miss the zip (see scripts/payload.test.mjs).
//
//   node scripts/payload.mjs <package>
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, resolvePayload, slug } from "./install-extension.mjs";

const INSTALLERS = [
  "scripts/extension-key.mjs",
  "scripts/install-host.mjs",
  "scripts/uninstall-host.mjs",
];

const NOT_SHIPPED = {
  "presence-suite": {
    "native/selftest.mjs": "development selftest; the shipped host exposes --selftest",
  },
};

function filesUnder(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(full, base, out);
    else out.push(full.slice(base.length + 1).split("\\").join("/"));
  }
  return out;
}

export function shippedFiles(pkg) {
  const pkgDir = join(REPO_ROOT, "packages", pkg);
  const manifest = JSON.parse(readFileSync(join(pkgDir, "manifest.json"), "utf8"));
  const files = new Set(resolvePayload(pkgDir));
  if (Array.isArray(manifest.permissions) && manifest.permissions.includes("nativeMessaging")) {
    const skipped = NOT_SHIPPED[pkg] ?? {};
    for (const rel of filesUnder(join(pkgDir, "native"))) {
      if (!Object.hasOwn(skipped, "native/" + rel)) files.add("native/" + rel);
    }
    for (const rel of INSTALLERS) {
      if (existsSync(join(pkgDir, ...rel.split("/")))) files.add(rel);
    }
  }
  return [...files].sort();
}

function main(argv) {
  const pkg = argv[0];
  if (!pkg || pkg.startsWith("-")) {
    console.error("usage: node scripts/payload.mjs <package>");
    process.exit(2);
  }
  if (!existsSync(join(REPO_ROOT, "packages", pkg, "manifest.json"))) {
    console.error(`payload: unknown package ${pkg}`);
    process.exit(1);
  }
  for (const rel of shippedFiles(pkg)) {
    if (!statSync(join(REPO_ROOT, "packages", pkg, ...rel.split("/"))).isFile()) {
      console.error(`payload: ${pkg}/${rel} is not a file`);
      process.exit(1);
    }
  }
  process.stdout.write(shippedFiles(pkg).join(" "));
}

if (process.argv[1] && process.argv[1].endsWith("payload.mjs")) main(process.argv.slice(2));

export { NOT_SHIPPED, INSTALLERS, slug };
