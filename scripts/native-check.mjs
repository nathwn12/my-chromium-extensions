#!/usr/bin/env node
// Consistency gate for the vendored native layer. Exits 1 with a named reason
// for canonical files missing, vendored files missing, or SHA-256 drift.
// crunchy-presence's ipc.mjs and arrpc.mjs are an explicit per-package override:
// their divergence is a separate merge decision, not drift.
// Usage: node scripts/native-check.mjs [--root <dir>]

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGES = Object.freeze([
  "presence-suite",
  "crunchy-presence",
  "youtube-music-presence",
]);
export const CANONICAL_DIR = "packages/native-core";
export const CANONICAL_FILES = Object.freeze([
  "extension-key.mjs",
  "native-framing.mjs",
  "ipc.mjs",
  "arrpc.mjs",
]);
export const DEST = Object.freeze({
  "extension-key.mjs": "scripts/extension-key.mjs",
  "native-framing.mjs": "native/native-framing.mjs",
  "ipc.mjs": "native/ipc.mjs",
  "arrpc.mjs": "native/arrpc.mjs",
});
/** Per-package allowlist of files that intentionally keep their own bytes. */
export const OVERRIDES = Object.freeze({
  "crunchy-presence": ["ipc.mjs", "arrpc.mjs"],
  "presence-suite": ["ipc.mjs"],
});

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const rel = (...parts) => parts.join("/");

export function targets() {
  return PACKAGES.flatMap((pkg) =>
    CANONICAL_FILES.map((file) => ({
      pkg,
      file,
      dest: rel("packages", pkg, DEST[file]),
      override: (OVERRIDES[pkg] ?? []).includes(file),
    })),
  );
}

/** Run every predicate against root and return {kind,file,reason} findings. */
export function runCheck(root) {
  const findings = [];
  const add = (kind, file, reason) => findings.push({ kind, file, reason });
  const canonical = new Map();

  for (const file of CANONICAL_FILES) {
    const base = rel(CANONICAL_DIR, file);
    const path = join(root, ...base.split("/"));
    if (!existsSync(path) || !statSync(path).isFile()) {
      add("canonical-missing", base, "canonical source is missing");
      continue;
    }
    canonical.set(file, hash(readFileSync(path)));
  }

  for (const target of targets()) {
    const path = join(root, ...target.dest.split("/"));
    if (!existsSync(path) || !statSync(path).isFile()) {
      add("missing", target.dest, "vendored copy is missing");
      continue;
    }
    if (target.override) continue;
    const reference = canonical.get(target.file);
    if (reference === undefined) continue;
    const actual = hash(readFileSync(path));
    if (actual !== reference) {
      add("hash-drift", target.dest, `SHA-256 ${actual} differs from canonical ${reference}`);
    }
  }
  return findings;
}

export function rootFrom(argv) {
  const i = argv.indexOf("--root");
  if (i < 0) return resolve(dirname(fileURLToPath(import.meta.url)), "..");
  if (!argv[i + 1]) {
    console.error("native-check: --root needs a directory");
    process.exit(2);
  }
  return resolve(argv[i + 1]);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = rootFrom(process.argv);
  const findings = runCheck(root);
  if (findings.length === 0) {
    console.log("native-check: no drift; vendored native files match native-core (crunchy ipc/arrpc overridden)");
    process.exit(0);
  }
  for (const { kind, file, reason } of findings) console.error(`FAIL [${kind}] ${file}: ${reason}`);
  console.error(`native-check: ${findings.length} finding(s) (root: ${root})`);
  process.exit(1);
}
