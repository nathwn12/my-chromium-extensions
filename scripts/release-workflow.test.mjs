import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("release workflow requires a product choice for manual runs", () => {
  assert.match(workflow, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+product:/);
  assert.match(workflow, /required:\s*true/);
});

test("release workflow builds and publishes only the selected product", () => {
  assert.ok(workflow.includes('PRODUCT: ${{ steps.release-ref.outputs.product }}'));
  assert.ok(workflow.includes('REF_NAME%%@*'));
  assert.ok(workflow.includes('case "$PRODUCT" in'));
  assert.ok(workflow.includes('unzip -l "dist/$PRODUCT.zip"'));
  assert.ok(workflow.includes('TAG: ${{ steps.release-ref.outputs.tag }}'));
  assert.ok(workflow.includes('publish "$PRODUCT" "$TAG"'));
  assert.doesNotMatch(workflow, /publish audio-normalizer audio-normalizer/);
  assert.doesNotMatch(workflow, /publish slowed-reverb slowed-reverb/);
  assert.doesNotMatch(workflow, /publish crunchy-presence crunchy-presence/);
  assert.doesNotMatch(workflow, /publish youtube-music-presence youtube-music-presence/);
});

test("release workflow triggers on versioned tags and keeps legacy name-only tags", () => {
  const products = [
    "audio-normalizer",
    "slowed-reverb",
    "crunchy-presence",
    "youtube-music-presence",
    "presence-suite",
  ];
  for (const product of products) {
    assert.ok(workflow.includes("- " + product + "@*"), product + " has a versioned trigger");
    assert.ok(workflow.includes("- " + product + "\n"), product + " keeps its legacy trigger");
  }
  assert.ok(workflow.includes("inputs.tag"), "manual runs can name a versioned release tag");
  assert.ok(workflow.includes("Release tag must be"), "the release tag is validated");
});

test("release workflow generates the body from the manifest", () => {
  assert.match(workflow, /body="\$\(node scripts\/release-body\.mjs "\$pkg" "\$tag"\)"/);
  assert.doesNotMatch(workflow, /\*\*Install:\*\* download the zip/);
  assert.doesNotMatch(workflow, /\*\*Native host:\*\* run/);
  assert.match(workflow, /title="\$\(name "\$pkg"\) \$\(version "\$pkg"\)"/);
  assert.match(workflow, /gh release view "\$tag"/);
  assert.match(workflow, /gh release upload "\$tag" "dist\/\$pkg\.zip" --clobber/);
});

test("release workflow checks the shipped zip before publishing", () => {
  assert.match(
    workflow,
    /node scripts\/check-release-asset\.mjs --zip "dist\/\$PRODUCT\.zip" --product "\$PRODUCT"/
  );
});

test("release workflow uses a per-product concurrency group", () => {
  // A constant group queues only one pending run; five tag pushes dropped three.
  assert.doesNotMatch(workflow, /group:\s*release\r?\n/);
  assert.match(
    workflow,
    /group:\s*release-\$\{\{\s*github\.event_name == 'workflow_dispatch'\s*&&\s*inputs\.product\s*\|\|\s*github\.ref_name\s*\}\}/
  );
  assert.match(workflow, /cancel-in-progress:\s*false/);
});
