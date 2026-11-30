import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const sweep = readFileSync(new URL("../.github/workflows/orphan-sweep.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("release workflow requires a product choice for manual runs", () => {
  assert.match(workflow, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+product:/);
  assert.match(workflow, /required:\s*true/);
});

test("dispatch is the only entry point", () => {
  assert.doesNotMatch(workflow, /^  push:/m, "no push trigger");
  assert.doesNotMatch(workflow, /- presence-suite@\*/, "no tag patterns");
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /Pushing a tag by hand starts nothing/);
});

test("release workflow builds and publishes only the selected product", () => {
  assert.ok(workflow.includes('PRODUCT: ${{ needs.resolve.outputs.product }}'));
  assert.ok(workflow.includes('case "$PRODUCT" in'));
  assert.ok(workflow.includes('unzip -l "dist/$PRODUCT.zip"'));
  assert.ok(workflow.includes('TAG: ${{ needs.resolve.outputs.tag }}'));
  assert.ok(workflow.includes('publish "$PRODUCT" "$TAG"'));
  assert.doesNotMatch(workflow, /publish audio-normalizer audio-normalizer/);
  assert.doesNotMatch(workflow, /publish slowed-reverb slowed-reverb/);
  assert.doesNotMatch(workflow, /publish crunchy-presence crunchy-presence/);
  assert.doesNotMatch(workflow, /publish youtube-music-presence youtube-music-presence/);
});

test("release workflow generates the body from the manifest", () => {
  assert.match(workflow, /body="\$\(node scripts\/release-body\.mjs "\$pkg" "\$tag"\)"/);
  assert.match(workflow, /title="\$\(name "\$pkg"\) \$\(version "\$pkg"\)"/);
  assert.match(workflow, /gh release view "\$tag"/);
  assert.match(workflow, /gh release upload "\$tag" "dist\/\$pkg\.zip" --clobber/);
});

test("release workflow checks the shipped zip before publishing", () => {
  assert.match(workflow, /node scripts\/check-release-asset\.mjs --zip "dist\/\$PRODUCT\.zip" --product "\$PRODUCT"/);
});

test("release workflow uses one concurrency group per product", () => {
  assert.match(workflow, /  release:\n    needs: resolve\n    permissions:\n      contents: write\n      checks: read\n    concurrency:\n      group: release-\$\{\{ needs\.resolve\.outputs\.product \}\}\n      cancel-in-progress: false/);
  assert.match(workflow, /product: \$\{\{ steps\.resolve\.outputs\.product \}\}/);
});

test("permissions are least-privilege per job", () => {
  assert.match(workflow, /^permissions:\n  contents: read\n/m);
  assert.doesNotMatch(workflow, /^permissions:\n  contents: write/m);
  assert.match(workflow, /  release:\n    needs: resolve\n    permissions:\n      contents: write\n      checks: read/);
  assert.match(sweep, /^permissions:\n  contents: read$/m);
});

test("release workflow owns creation of annotated versioned tags", () => {
  assert.match(workflow, /id: create-tag/);
  assert.match(workflow, /git -c user\.name=github-actions\[bot\] -c user\.email=41898282\+github-actions\[bot\]@users\.noreply\.github\.com tag -a "\$TAG" "\$head" -m "\$PRODUCT \$\{TAG##\*@\}"/);
  assert.doesNotMatch(workflow, /git tag "\$TAG" "\$head"/);
  assert.match(workflow, /points at commit \$existing; checked-out commit is \$head/);
  assert.match(workflow, /echo "TAG_ATTEMPTED=1" >> "\$GITHUB_ENV"/);
  assert.match(workflow, /echo "TAG_CREATED=1" >> "\$GITHUB_ENV"/);
  assert.match(workflow, /echo "RELEASE_ATTEMPTED=1" >> "\$GITHUB_ENV"/);
  assert.ok(workflow.indexOf("id: create-tag") < workflow.indexOf("name: Version coherence"));
});

test("a pre-existing versioned tag is reused or refused on the dereferenced commit", () => {
  assert.match(workflow, /refs\/release-check\/\$TAG\^\{commit\}/);
  assert.match(workflow, /A published version is immutable; refusing to move it/);
  assert.match(workflow, /reusing it without rewriting/);
  assert.doesNotMatch(workflow, /git tag -f "\$TAG"/);
});

test("cleanup runs in the publishing job, release first, then dereferences the tag", () => {
  assert.match(workflow, /name: Clean up this run's partial release and tag\n\s+if: \$\{\{ failure\(\) \|\| cancelled\(\) \}\}/);
  assert.doesNotMatch(workflow, /^  cleanup:/m);
  assert.match(workflow, /if \[ "\$\{RELEASE_ATTEMPTED:-\}" = "1" \][\s\S]*gh release delete "\$TAG" --yes[\s\S]*if \[ "\$\{TAG_ATTEMPTED:-\}" = "1" \][\s\S]*git push "\$remote" --delete "refs\/tags\/\$TAG"/);
  assert.match(workflow, /refs\/cleanup-check\/\$TAG\^\{commit\}/);
  assert.match(workflow, /"\$tag_commit" = "\$head"/);
  assert.match(workflow, /! gh release view "\$TAG"/);
});

test("dry run probes an annotated tag ref and skips publishing", () => {
  assert.match(workflow, /name: Probe token push capability \(dry run only\)/);
  assert.match(workflow, /git -c user\.name=github-actions\[bot\] -c user\.email=41898282\+github-actions\[bot\]@users\.noreply\.github\.com tag -a "\$probe" "\$GITHUB_SHA" -m "\$PRODUCT dry-run probe"/);
  assert.match(workflow, /refs\/tags\/\$PRODUCT-dryrun-\$GITHUB_RUN_ID/);
  assert.match(workflow, /name: Overwrite selected release\n\s+if: \$\{\{ !inputs\.dry_run \}\}/);
  assert.match(workflow, /name: Version coherence/);
});


test("tag version is asserted early, including in dry runs", () => {
  assert.match(workflow, /name: Assert tag version matches manifest\n\s+if: \$\{\{ needs\.resolve\.outputs\.versioned == 'true' \}\}/);
  assert.match(workflow, /node scripts\/check-tag-version\.mjs "\$PRODUCT" "\$TAG"/);
  const asserted = workflow.indexOf("name: Assert tag version matches manifest");
  const tagged = workflow.indexOf("name: Create versioned release tag");
  const coherence = workflow.indexOf("name: Version coherence");
  assert.ok(asserted > 0 && asserted < tagged && tagged < coherence, "assertion precedes tag creation and coherence");
});

test("cleanup keeps only a complete publish of the tag", () => {
  assert.match(workflow, /asset version \$asset_version does not match tag version \$version; removing wrong publish/);
  assert.match(workflow, /Release \$TAG is a complete publish of \$version; kept the published record/);
  assert.doesNotMatch(workflow, /already has \$PRODUCT\.zip; kept the published record/);
});
test("versioned dispatch verifies ref ancestry and green CI before publishing", () => {
  assert.match(workflow, /sha:\n\s+description:[^\n]*\n\s+required: true\n\s+type: string/);
  assert.match(workflow, /Missing dispatch sha: an explicit main HEAD sha is required; refusing to publish/);
  assert.match(workflow, /checked-out HEAD is \$head but inputs\.sha is \$SHA/);
  assert.match(workflow, /git merge-base --is-ancestor "\$head" "\$main"/);
  assert.match(workflow, /select\(\.name=="root-gate"\)/);
  assert.ok(workflow.indexOf("Require green CI") < workflow.indexOf("Create versioned release tag"));
});

test("readback and stable-pointer move are last, with a numeric semver guard", () => {
  assert.match(workflow, /name: Verify published release and asset/);
  assert.match(workflow, /gh release download "\$TAG" --repo "\$\{GITHUB_REPOSITORY\}" --pattern "\$PRODUCT\.zip"/);
  assert.match(workflow, /Asset manifest version \$asset_version does not match tag version \$version/);
  assert.match(workflow, /refs\/release-readback\/\$TAG\^\{commit\}/);
  assert.match(workflow, /name: Move stable pointer to the published version/);
  assert.match(workflow, /if: \$\{\{ !inputs\.dry_run && needs\.resolve\.outputs\.versioned == 'true' \}\}/);
  assert.match(workflow, /git show "refs\/stable-check\/\$PRODUCT:packages\/\$PRODUCT\/manifest\.json"/);
  assert.match(workflow, /node scripts\/semver-gt\.mjs "\$version" "\$stable_version"/);
  assert.match(workflow, /No stable tag \$PRODUCT exists; no version floor on first publish/);
  assert.match(workflow, /::warning::\$message/);
  assert.match(workflow, /stable pointer left at \$stable_version because \$version is not greater than \$stable_version/);
  assert.doesNotMatch(workflow, /Refusing to move stable pointer \$PRODUCT/);
  assert.match(workflow, /git push --force "\$remote" "refs\/tags\/\$PRODUCT"/);
  assert.ok(workflow.indexOf("Move stable pointer") > workflow.indexOf("Verify published release"));
  assert.ok(workflow.indexOf("Move stable pointer") < workflow.indexOf("Clean up this run"));
});

test("orphan sweep lives in its own daily report-only workflow", () => {
  assert.doesNotMatch(workflow, /orphan-sweep:/);
  assert.match(sweep, /cron: "17 3 \* \* \*"/);
  assert.match(sweep, /workflow_dispatch:/);
  assert.match(sweep, /ORPHAN TAG \(no release\)/);
  assert.match(sweep, /ORPHAN RELEASE \(no tag\)/);
  assert.match(sweep, /if \[ "\$STRICT" = "true" \]/);
  assert.doesNotMatch(sweep, /git push|release delete|tag -d/);
});


test("annotated tag commands carry an explicit committer identity", () => {
  const identity = "git -c user.name=github-actions[bot] -c user.email=41898282+github-actions[bot]@users.noreply.github.com tag -a";
  const lines = workflow.split("\n").filter((line) => line.includes("tag -a"));
  assert.equal(lines.length, 2, "versioned and probe tags are the only annotated tag commands");
  for (const line of lines) assert.ok(line.includes(identity), line);
});
test("resolve accepts a parseable wrong-version tag for the rehearsal", () => {
  assert.match(workflow, /case "\$tag" in\n\s+"\$product"\|"\$product"@\*\)/);
  assert.match(workflow, /Release tag must be \$product or \$product@<version>/);
});
