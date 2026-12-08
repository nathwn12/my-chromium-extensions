import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CANONICAL_DIR,
  CANONICAL_FILES,
  runCheck,
  targets,
} from "./native-check.mjs";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-check-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ...CANONICAL_DIR.split("/")), { recursive: true });
  for (const file of CANONICAL_FILES) {
    await writeFile(path.join(root, ...CANONICAL_DIR.split("/"), file), `canonical:${file}\n`);
  }
  for (const target of targets()) {
    const dest = path.join(root, ...target.dest.split("/"));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(
      dest,
      target.override ? `own:${target.pkg}:${target.file}\n` : `canonical:${target.file}\n`,
    );
  }
  return root;
}

test("a synced tree has no findings", async (t) => {
  assert.deepEqual(runCheck(await fixture(t)), []);
});

test("drift is reported with the file and both hashes", async (t) => {
  const root = await fixture(t);
  const dest = path.join(root, "packages", "youtube-music-presence", "native", "arrpc.mjs");
  await writeFile(dest, "tampered\n");
  const findings = runCheck(root);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "hash-drift");
  assert.equal(findings[0].file, "packages/youtube-music-presence/native/arrpc.mjs");
  assert.match(findings[0].reason, /SHA-256 [0-9a-f]+ differs from canonical [0-9a-f]+/);
});

test("crunchy ipc/arrpc are an allowlist, but their absence is still a finding", async (t) => {
  const root = await fixture(t);
  await writeFile(path.join(root, "packages", "crunchy-presence", "native", "ipc.mjs"), "own:new\n");
  assert.deepEqual(runCheck(root), []);
  await rm(path.join(root, "packages", "crunchy-presence", "native", "arrpc.mjs"));
  const findings = runCheck(root);
  assert.deepEqual(findings.map((f) => [f.kind, f.file]), [
    ["missing", "packages/crunchy-presence/native/arrpc.mjs"],
  ]);
});

test("missing canonical source is a named finding", async (t) => {
  const root = await fixture(t);
  await rm(path.join(root, ...CANONICAL_DIR.split("/"), "ipc.mjs"));
  const findings = runCheck(root);
  assert.ok(findings.some((f) => f.kind === "canonical-missing" && f.file.endsWith("native-core/ipc.mjs")));
});

test("native-sync restores only the non-overridden files, byte for byte", async (t) => {
  const root = await fixture(t);
  const canonical = await readFile(path.join(root, ...CANONICAL_DIR.split("/"), "ipc.mjs"));
  const ownPath = path.join(root, "packages", "crunchy-presence", "native", "ipc.mjs");
  await writeFile(ownPath, "own:do-not-touch\n");
  await writeFile(
    path.join(root, "packages", "presence-suite", "native", "ipc.mjs"),
    "tampered\n",
  );
  execFileSync(process.execPath, [path.join(SCRIPTS, "native-sync.mjs"), "--root", root], {
    encoding: "utf8",
  });
  assert.equal(
    await readFile(path.join(root, "packages", "presence-suite", "native", "ipc.mjs"), "utf8"),
    "tampered\n",
  );
  assert.equal(await readFile(ownPath, "utf8"), "own:do-not-touch\n");
  assert.deepEqual(runCheck(root), []);
});
