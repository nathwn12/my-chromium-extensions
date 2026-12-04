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

test("resolve exposes only the product; no versioned tag or tag input exists", () => {
  assert.match(workflow, /outputs:\s*\n\s+product: \${{ steps.resolve.outputs.product }}\s*\n\s+steps:/);
  assert.doesNotMatch(workflow, /versioned/);
  assert.doesNotMatch(workflow, /^      tag:/m);
  assert.doesNotMatch(workflow, /Create versioned release tag/);
  assert.doesNotMatch(workflow, /\${TAG##\*@}/);
  assert.doesNotMatch(workflow, /\${TAG:-}/);
});

test("release workflow builds and publishes only the selected product", () => {
  assert.ok(workflow.includes('PRODUCT: \${{ needs.resolve.outputs.product }}'));
  assert.ok(workflow.includes('case "\$PRODUCT" in'));
  assert.ok(workflow.includes('unzip -l "dist/\$PRODUCT.zip"'));
  assert.ok(workflow.includes('publish "\$PRODUCT"'));
  assert.ok(workflow.includes('gh release view "\$PRODUCT"'));
  assert.doesNotMatch(workflow, /publish audio-normalizer audio-normalizer/);
  assert.doesNotMatch(workflow, /publish slowed-reverb slowed-reverb/);
  assert.doesNotMatch(workflow, /publish crunchy-presence crunchy-presence/);
  assert.doesNotMatch(workflow, /publish youtube-music-presence youtube-music-presence/);
});

test("release workflow generates the body from the manifest without a tag argument", () => {
  assert.match(workflow, /body="\$\(node scripts\/release-body\.mjs "\$pkg"\)"/);
  assert.doesNotMatch(workflow, /release-body\.mjs "\$pkg" "\$tag"/);
  assert.match(workflow, /title="\$\(name "\$pkg"\) \$\(version "\$pkg"\)"/);
  assert.match(workflow, /gh release edit "\$pkg" --title "\$title" --notes "\$body"/);
  assert.match(workflow, /gh release create "\$pkg" --title "\$title" --notes "\$body" --target/);
  assert.match(workflow, /gh release upload "\$pkg" "dist\/\$pkg\.zip" --clobber/);
});

test("release workflow checks the shipped zip before publishing", () => {
  assert.match(workflow, /node scripts\/check-release-asset\.mjs --zip "dist\/\$PRODUCT\.zip" --product "\$PRODUCT"/);
});

test("release workflow uses one concurrency group per product", () => {
  assert.match(workflow, /  release:\n    needs: resolve\n    permissions:\n      contents: write\n      checks: read\n    concurrency:\n      group: release-\${{ needs\.resolve\.outputs\.product }}\n      cancel-in-progress: false/);
  assert.match(workflow, /product: \${{ steps\.resolve\.outputs\.product }}/);
});

test("permissions are least-privilege per job", () => {
  assert.match(workflow, /^permissions:\n  contents: read\n/m);
  assert.doesNotMatch(workflow, /^permissions:\n  contents: write/m);
  assert.match(workflow, /  release:\n    needs: resolve\n    permissions:\n      contents: write\n      checks: read/);
  assert.match(sweep, /^permissions:\n  contents: read$/m);
});

test("only the dry-run probe creates an annotated tag, with an explicit identity", () => {
  const identity = "git -c user.name=github-actions[bot] -c user.email=41898282+github-actions[bot]@users.noreply.github.com tag -a";
  const lines = workflow.split("\n").filter((line) => line.includes("tag -a"));
  assert.equal(lines.length, 1, "the probe is the only annotated tag command");
  assert.ok(lines[0].includes(identity), lines[0]);
  assert.match(workflow, /probe="\$PRODUCT-dryrun-\$GITHUB_RUN_ID"/, "the tag name is short");
  assert.match(workflow, /git push "\$remote" "refs\/tags\/\$probe"/, "pushed as an explicit refspec");
  assert.doesNotMatch(workflow, /probe="refs\/tags\//, "a full ref is never used as the tag name");
  assert.match(workflow, /name: Overwrite selected release\n\s+if: \${{ !inputs\.dry_run }}/);
});

test("dispatch SHA ancestry and green CI gate every publish, not a versioned branch", () => {
  assert.match(workflow, /sha:\n\s+description:[^\n]*\n\s+required: true\n\s+type: string/);
  assert.match(workflow, /name: Assert dispatch SHA and main ancestry\n\s+if: \${{ github\.event_name == 'workflow_dispatch' }}/);
  assert.match(workflow, /Missing dispatch sha: an explicit main HEAD sha is required; refusing to publish/);
  assert.match(workflow, /checked-out HEAD is \$head but inputs\.sha is \$SHA/);
  assert.match(workflow, /git merge-base --is-ancestor "\$head" "\$main"/);
  assert.match(workflow, /name: Require green CI on main at the dispatch SHA\n\s+if: \${{ github\.event_name == 'workflow_dispatch' }}/);
  assert.match(workflow, /select\(\.name=="root-gate"\)/);
  const gate = workflow.indexOf("Require green CI");
  assert.ok(gate > 0 && gate < workflow.indexOf("Overwrite selected release"));
});

test("product tag is force-moved last, behind a numeric semver floor", () => {
  assert.match(workflow, /name: Move product tag to the published version\n\s+if: \${{ !inputs\.dry_run }}/);
  assert.match(workflow, /git show "refs\/tag-check\/\$PRODUCT:packages\/\$PRODUCT\/manifest\.json"/);
  assert.match(workflow, /node scripts\/semver-gt\.mjs "\$version" "\$stable_version"/);
  assert.match(workflow, /No product tag \$PRODUCT exists; no version floor on first publish/);
  assert.match(workflow, /Product tag \$PRODUCT already points at \$head; nothing to move/);
  assert.match(workflow, /same version, newer commit/, "an equal version at a newer commit is a republish");
  assert.match(workflow, /if \[ "\$version" = "\$stable_version" \]/, "the republish branch is explicit");
  assert.match(workflow, /::warning::\$message/);
  assert.match(workflow, /TAG_SKIPPED=1/);
  assert.match(workflow, /git tag -f "\$PRODUCT" "\$head"/);
  assert.match(workflow, /git push --force "\$remote" "refs\/tags\/\$PRODUCT"/);
  assert.match(workflow, /TAG_MOVED=1/);
  const overwrite = workflow.indexOf("Overwrite selected release");
  const moved = workflow.indexOf("Move product tag");
  const verified = workflow.indexOf("Verify published release, asset and tag");
  assert.ok(overwrite < moved && moved < verified, "the tag is the last mutation");
  assert.ok(workflow.indexOf("Report incomplete publish") > verified);
});

test("readback proves the published release, the zip's own manifest and the peeled product tag", () => {
  assert.match(workflow, /name: Verify published release, asset and tag/);
  assert.match(workflow, /gh release download "\$PRODUCT" --repo "\${GITHUB_REPOSITORY}" --pattern "\$PRODUCT\.zip"/);
  assert.match(workflow, /Asset manifest version \$asset_version does not match manifest version \$version at \$head/);
  assert.ok(workflow.includes("refs/release-readback/$PRODUCT^{commit}"));
  assert.match(workflow, /Product tag \$PRODUCT resolves to \$tag_commit, expected \$head/);
  assert.match(workflow, /"\${TAG_SKIPPED:-}" = "1"/, "a tag left by the semver floor is a warning, not a green readback claim");
});

test("zip step captures payload output without process substitution under set -e", () => {
  assert.doesNotMatch(workflow, /read -r -a files < </);
  assert.match(workflow, /payload=\$\(node scripts\/payload\.mjs /);
  assert.equal((workflow.match(/read -r -a files <<< "\$payload"/g) ?? []).length, 5);
});

test("failure reports an incomplete overwrite without deleting a live release or tag", () => {
  assert.match(workflow, /name: Report incomplete publish on failure\n\s+if: \${{ failure\(\) \|\| cancelled\(\) }}/);
  assert.doesNotMatch(workflow, /^  cleanup:/m);
  assert.doesNotMatch(workflow, /gh release delete/);
  assert.doesNotMatch(workflow, /git push "\$remote" --delete "refs\/tags\/\$PRODUCT"/);
  assert.match(workflow, /if \[ "\${TAG_MOVED:-}" != "1" \] && \[ "\${TAG_SKIPPED:-}" != "1" \]/);
  assert.match(workflow, /refs\/tags\/\$PRODUCT was not moved to \$head/);
  assert.match(workflow, /::error::\$problem/);
  assert.match(workflow, /## Incomplete release overwrite/);
});

test("the zip step appends the payload-derived runtime files for RPC products only", () => {
  assert.ok(workflow.includes('runtime=$(node scripts/payload.mjs --runtime "$PRODUCT")'));
  assert.ok(workflow.includes('if [ -n "$runtime" ]; then'));
  assert.ok(workflow.includes('read -r -a runtime_files <<< "$runtime"'));
  assert.ok(workflow.includes('(zip -r "dist/$PRODUCT.zip" "${runtime_files[@]}")'));
  const staging = workflow.indexOf("Stage verified portable Node runtime");
  const zip = workflow.indexOf("Zip selected extension");
  assert.ok(staging >= 0 && staging < zip, "the runtime is staged before it is zipped");
});

test("the published asset readback verifies the real node.exe SHA for RPC products", () => {
  assert.match(workflow, /NODE_EXE_SHA256: 14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623/);
  assert.match(workflow, /crunchy-presence\|youtube-music-presence\|presence-suite\)\n\s+asset_node_sha=/);
  assert.ok(
    workflow.includes('asset_node_sha="$(unzip -p "$tmp/$PRODUCT.zip" runtime/node.exe | sha256sum | awk \'{ print $1 }\')"'),
    "the published node.exe is hashed from the downloaded asset"
  );
  assert.ok(workflow.includes('[ "$asset_node_sha" != "$NODE_EXE_SHA256" ]'));
  const download = workflow.indexOf('gh release download "$PRODUCT"');
  const readback = workflow.indexOf("asset_node_sha=");
  assert.ok(download >= 0 && download < readback, "readback runs on the downloaded asset");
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
