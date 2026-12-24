#!/usr/bin/env node

import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { CANONICAL_DIR, CANONICAL_FILES, rootFrom, targets } from "./native-check.mjs";

const root = rootFrom(process.argv);

for (const file of CANONICAL_FILES) {
  const path = join(root, ...CANONICAL_DIR.split("/"), file);
  if (!existsSync(path) || !statSync(path).isFile()) {
    console.error(`native-sync: missing canonical ${CANONICAL_DIR}/${file}`);
    process.exit(1);
  }
}

let written = 0;
for (const target of targets()) {
  if (target.override) {
    console.log(`skipped ${target.dest} (per-package override)`);
    continue;
  }
  const source = join(root, ...CANONICAL_DIR.split("/"), target.file);
  const dest = join(root, ...target.dest.split("/"));
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(source, dest);
  written += 1;
  console.log(`wrote ${target.dest}`);
}
console.log(`native-sync: ${written} file(s) written; vendored copies are committed static files, not build output`);
