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
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, resolvePayload, slug } from "./install-extension.mjs";

export const NODE_VERSION = "26.14.0";
export const NODE_ZIP_SHA256 = "3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c";
export const NODE_EXE_SHA256 = "14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623";
export const NODE_RELEASE_KEY_FINGERPRINT = "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356";
export const RUNTIME_EXE_FILE = "runtime/node.exe";
export const RUNTIME_FILES = ["runtime/LICENSE", RUNTIME_EXE_FILE];

const INSTALLERS = [
  "scripts/extension-key.mjs",
  "scripts/install-host.mjs",
  "scripts/uninstall-host.mjs",
  "scripts/setup.ps1",
  "scripts/setup.cmd",
  // presence-suite root double-click entry point; absent from other packages.
  "setup.cmd",
];

const SETUP_FILES = new Set(["scripts/setup.ps1", "scripts/setup.cmd"]);
// presence-suite owns a diverged setup.ps1: its launcher resolves the pinned
// runtime from %~dp0 so cmd.exe never decodes a non-ASCII absolute path.
// Other products keep the canonical copy byte-identical.
export const PACKAGE_SETUP_OVERRIDES = new Set(["presence-suite"]);

const NOT_SHIPPED = {};

/** Batch files must carry CRLF in the zip, whatever the checkout's line endings. */
export function toCrLf(text) {
  return text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
}

/** Normalize every .cmd payload entry of one package in place before zipping. */
export function normalizeCmdPayload(pkg) {
  const cmdFiles = shippedFiles(pkg).filter((rel) => /\.cmd$/i.test(rel));
  for (const rel of cmdFiles) {
    const full = join(REPO_ROOT, "packages", pkg, ...rel.split("/"));
    const original = readFileSync(full, "utf8");
    const normalized = toCrLf(original);
    if (original !== normalized) writeFileSync(full, normalized, "utf8");
  }
  return cmdFiles;
}

function filesUnder(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(full, base, out);
    else out.push(full.slice(base.length + 1).split("\\").join("/"));
  }
  return out;
}

export function hasNativeHost(pkg) {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "packages", pkg, "manifest.json"), "utf8"));
  return Array.isArray(manifest.permissions) && manifest.permissions.includes("nativeMessaging");
}

export function runtimeFiles(pkg) {
  return hasNativeHost(pkg) ? [...RUNTIME_FILES] : [];
}

export function verifyRuntime(stagingDir = REPO_ROOT, expectedHash = NODE_EXE_SHA256) {
  for (const rel of RUNTIME_FILES) {
    const full = join(stagingDir, ...rel.split("/"));
    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`runtime: missing ${rel}`);
  }
  const exe = readFileSync(join(stagingDir, ...RUNTIME_EXE_FILE.split("/")));
  const actual = createHash("sha256").update(exe).digest("hex");
  if (actual !== expectedHash) throw new Error(`runtime: node.exe sha256 ${actual} is not ${expectedHash}`);
  return actual;
}

export function shippedFiles(pkg) {
  const pkgDir = join(REPO_ROOT, "packages", pkg);
  const files = new Set(resolvePayload(pkgDir));
  if (hasNativeHost(pkg)) {
    const skipped = NOT_SHIPPED[pkg] ?? {};
    for (const rel of filesUnder(join(pkgDir, "native"))) {
      if (!Object.hasOwn(skipped, "native/" + rel)) files.add("native/" + rel);
    }
    for (const rel of INSTALLERS) {
      const packaged = join(pkgDir, ...rel.split("/"));
      if (!existsSync(packaged)) continue;
      if (SETUP_FILES.has(rel) && !PACKAGE_SETUP_OVERRIDES.has(pkg)) {
        const canonical = join(REPO_ROOT, "scripts", rel.split("/")[1]);
        if (readFileSync(packaged, "utf8") !== readFileSync(canonical, "utf8")) {
          throw new Error(`payload: ${pkg}/${rel} differs from scripts/${rel.split("/")[1]}`);
        }
      }
      files.add(rel);
    }
  }
  return [...files].sort();
}

function main(argv) {
  const pkg = argv[0];
  if (pkg === "--verify-runtime") {
    try {
      console.log(`runtime: node.exe sha256 ${verifyRuntime()}`);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    return;
  }
  if (pkg === "--normalize") {
    const target = argv[1];
    if (!target || target.startsWith("-")) {
      console.error("usage: node scripts/payload.mjs --normalize <package>");
      process.exit(2);
    }
    process.stdout.write(`normalized ${normalizeCmdPayload(target).length} .cmd file(s)\n`);
    return;
  }
  if (pkg === "--runtime") {
    const target = argv[1];
    if (!target || target.startsWith("-") || !existsSync(join(REPO_ROOT, "packages", target, "manifest.json"))) {
      console.error("usage: node scripts/payload.mjs --runtime <package>");
      process.exit(2);
    }
    process.stdout.write(runtimeFiles(target).join(" "));
    return;
  }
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
