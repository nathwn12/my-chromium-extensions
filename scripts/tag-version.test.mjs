import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "check-tag-version.mjs");
const dir = mkdtempSync(join(tmpdir(), "tag-version-test-"));
mkdirSync(join(dir, "packages", "presence-suite"), { recursive: true });
writeFileSync(join(dir, "packages", "presence-suite", "manifest.json"), '{"version":"1.3.1"}\n');
after(() => rmSync(dir, { recursive: true, force: true }));

function check(tag) {
  return spawnSync(process.execPath, [SCRIPT, "presence-suite", tag, "--root", dir], { encoding: "utf8", windowsHide: true });
}

test("a mismatched tag fails before anything is created, naming both versions", () => {
  const result = check("presence-suite@9.9.9");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tag presence-suite@9\.9\.9 names version 9\.9\.9 but packages\/presence-suite\/manifest\.json version is 1\.3\.1; refusing to release a mismatched tag/);
});

test("a matching tag passes and a stable tag skips the assertion", () => {
  assert.equal(check("presence-suite@1.3.1").status, 0);
  const stable = check("presence-suite");
  assert.equal(stable.status, 0);
  assert.match(stable.stdout, /no version assertion/);
});
