#!/usr/bin/env node
// Pure mapping rows plus a throwaway git fixture; no repo files are touched.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  allSelection,
  buildCommands,
  discoverWorkspaces,
  githubSelection,
  isEmptySelection,
  mapFile,
  normalizePath,
  selectFromFiles,
  selectionOutput,
} from "./affected.mjs";

const SCRIPT = fileURLToPath(new URL("./affected.mjs", import.meta.url));
const REPO_ROOT = dirname(dirname(SCRIPT));
const WS = [
  { dir: "packages/audio-normalizer", name: "audio-normalizer" },
  { dir: "packages/youtube-music-presence", name: "youtube-music-presence" },
  { dir: "packages/slowed-reverb", name: "slowed-reverb" },
];

const select = (files) => selectFromFiles(files, WS);
const cleanEnv = () => {
  const env = { ...process.env };
  delete env.GITHUB_OUTPUT;
  delete env.BASE_SHA;
  return env;
};

const ZERO_SHA = "0".repeat(40);
const WORKSPACE_NAMES = ["audio-normalizer", "crunchy-presence", "presence-suite", "slowed-reverb", "youtube-music-presence"];

const selectionOf = (files) => select(files);

function makeGitFixture() {
  const fixture = mkdtempSync(join(tmpdir(), "affected-fixture-"));
  const git = (args) => spawnSync("git", args, { cwd: fixture, encoding: "utf8" });
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["config", "user.name", "fixture"]).status, 0);
  assert.equal(git(["config", "user.email", "fixture@example.test"]).status, 0);
  mkdirSync(join(fixture, "packages", "audio-normalizer"), { recursive: true });
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }));
  writeFileSync(join(fixture, "packages", "audio-normalizer", "package.json"), JSON.stringify({ name: "audio-normalizer" }));
  writeFileSync(join(fixture, "packages", "audio-normalizer", "background.js"), "one\n");
  writeFileSync(join(fixture, "README.md"), "# fixture\n");
  assert.equal(git(["add", "-A"]).status, 0);
  assert.equal(git(["commit", "-qm", "init"]).status, 0);
  return { fixture, git };
}

function loadCi() {
  return parseYaml(readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8"));
}

function runCli(args, cwd, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8", env: { ...cleanEnv(), ...env } });
}

test("docs-only files select nothing to run", () => {
  const found = select(["README.md", "docs/SPEC_FEED.md", "LICENSE"]);
  assert.equal(found.docsOnly, true);
  assert.equal(found.all, false);
  assert.equal(found.root, false);
  assert.deepEqual(found.packages, []);
});

test("one package file selects only that package", () => {
  const found = select(["packages/audio-normalizer/background.js"]);
  assert.deepEqual(found.packages, ["audio-normalizer"]);
  assert.equal(found.all, false);
  assert.equal(found.docsOnly, false);
});

test("ui-kit and native-core fail safe to all", () => {
  assert.equal(select(["packages/ui-kit/src/button.js"]).all, true);
  assert.equal(select(["packages/native-core/host.c"]).all, true);
});

test("root scripts select the root test:scripts lane", () => {
  const found = select(["scripts/affected.mjs"]);
  assert.equal(found.root, true);
  assert.equal(found.all, false);
  assert.deepEqual(found.packages, []);
});

test("root manifests and workflow config fail safe to all", () => {
  for (const file of ["package.json", "bun.lock", ".github/workflows/ci.yml", "tsconfig.base.json"]) {
    assert.equal(select([file]).all, true, file);
  }
});

test("unknown paths fail safe to all", () => {
  assert.equal(select(["somewhere/strange-file.xyz"]).all, true);
});

test("a music-style subdir still maps to its parent package", () => {
  const bucket = mapFile("packages/youtube-music-presence/music/style.css", WS);
  assert.deepEqual(bucket, { kind: "package", name: "youtube-music-presence" });
});

test("backslash paths normalize before mapping", () => {
  assert.equal(normalizePath("packages\\audio-normalizer\\background.js"), "packages/audio-normalizer/background.js");
  assert.deepEqual(select(["packages\\slowed-reverb\\src\\index.js"]).packages, ["slowed-reverb"]);
});

test("an empty diff selects nothing", () => {
  const found = select([]);
  assert.deepEqual(found, { all: false, root: false, docsOnly: false, packages: [] });
});

test("workspace discovery reads the root package.json globs", () => {
  const found = discoverWorkspaces(REPO_ROOT);
  assert.ok(found.some((entry) => entry.name === "audio-normalizer"));
  assert.ok(found.some((entry) => entry.name === "slowed-reverb"));
});

test("CLI emits testable JSON for a changed package in a throwaway repo", () => {
  const fixture = mkdtempSync(join(tmpdir(), "affected-fixture-"));
  try {
    const git = (args) => spawnSync("git", args, { cwd: fixture, encoding: "utf8" });
    assert.equal(git(["init", "-q"]).status, 0);
    assert.equal(git(["config", "user.name", "fixture"]).status, 0);
    assert.equal(git(["config", "user.email", "fixture@example.test"]).status, 0);
    mkdirSync(join(fixture, "packages", "audio-normalizer"), { recursive: true });
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }));
    writeFileSync(join(fixture, "packages", "audio-normalizer", "package.json"), JSON.stringify({ name: "audio-normalizer" }));
    writeFileSync(join(fixture, "packages", "audio-normalizer", "background.js"), "one\n");
    assert.equal(git(["add", "-A"]).status, 0);
    assert.equal(git(["commit", "-qm", "init"]).status, 0);
    writeFileSync(join(fixture, "packages", "audio-normalizer", "background.js"), "two\n");

    const run = spawnSync(process.execPath, [SCRIPT, "--base", "HEAD", "--github-output"], {
      cwd: fixture,
      encoding: "utf8",
      env: cleanEnv(),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      packages: "audio-normalizer",
      all: "false",
      root: "false",
      docs_only: "false",
      packages_json: '["audio-normalizer"]',
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("CLI writes GitHub output keys to $GITHUB_OUTPUT", () => {
  const fixture = mkdtempSync(join(tmpdir(), "affected-output-"));
  try {
    const output = join(fixture, "github-output");
    const run = spawnSync(process.execPath, [SCRIPT, "--all", "--github-output"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...cleanEnv(), GITHUB_OUTPUT: output },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "");
    const text = readFileSync(output, "utf8");
    assert.match(text, /^packages<<__AFFECTED_EOF__/);
    assert.match(text, /all=true/);
    assert.match(text, /docs_only=false/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("buildCommands runs nothing for docs-only selections", () => {
  assert.deepEqual(buildCommands({ all: false, root: false, docsOnly: true, packages: [] }), []);
});

test("buildCommands runs the original root test command once for all", () => {
  const commands = buildCommands({ all: true, root: false, docsOnly: false, packages: WORKSPACE_NAMES });
  assert.equal(commands.length, 1);
  assert.deepEqual(commands, [["bun", ["run", "test"]]]);
});

test("buildCommands runs the root scripts lane for root-only selections", () => {
  assert.deepEqual(buildCommands({ all: false, root: true, docsOnly: false, packages: [] }), [["bun", ["run", "test:scripts"]]]);
});

test("buildCommands runs one filter lane for a single package", () => {
  assert.deepEqual(
    buildCommands({ all: false, root: false, docsOnly: false, packages: ["audio-normalizer"] }),
    [["bun", ["run", "--filter", "audio-normalizer", "test"]]],
  );
});

test("buildCommands order root scripts before package filters", () => {
  assert.deepEqual(
    buildCommands({ all: false, root: true, docsOnly: false, packages: ["slowed-reverb", "youtube-music-presence"] }),
    [
      ["bun", ["run", "test:scripts"]],
      ["bun", ["run", "--filter", "slowed-reverb", "test"]],
      ["bun", ["run", "--filter", "youtube-music-presence", "test"]],
    ],
  );
});

test("packages_json is valid JSON and empty for docs-only, root-only and empty diffs", () => {
  const buckets = [selectionOf(["README.md"]), selectionOf(["scripts/affected.mjs"]), selectionOf([])];
  for (const selection of buckets) {
    const emitted = selectionOutput(selection).packages_json;
    assert.equal(typeof emitted, "string");
    assert.notEqual(emitted, "");
    assert.deepEqual(JSON.parse(emitted), []);
  }
});

test("packages_json lists every workspace when all is selected", () => {
  const real = discoverWorkspaces(REPO_ROOT);
  assert.deepEqual(real.map((entry) => entry.name), WORKSPACE_NAMES);
  const fallback = selectFromFiles(["package.json"], real);
  assert.equal(fallback.all, true);
  assert.deepEqual(JSON.parse(selectionOutput(fallback).packages_json), WORKSPACE_NAMES);
  assert.deepEqual(JSON.parse(selectionOutput({ all: true, root: false, docsOnly: false, packages: WORKSPACE_NAMES }).packages_json), WORKSPACE_NAMES);
});

test("a zero base ref fails safe to all on this repo instead of failing the job", () => {
  const output = join(mkdtempSync(join(tmpdir(), "affected-zerosha-")), "github-output");
  try {
    const run = spawnSync(process.execPath, [SCRIPT, "--base", ZERO_SHA, "--head", "HEAD", "--github-output"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...cleanEnv(), GITHUB_OUTPUT: output },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /affected: scope resolution failed \(.*\); failing safe to all/);
    const text = readFileSync(output, "utf8");
    assert.match(text, /all=true/);
    assert.match(text, /root=true/);
    assert.match(text, /docs_only=false/);
    const json = /^packages_json=(.*)$/m.exec(text);
    assert.ok(json, text);
    assert.deepEqual(JSON.parse(json[1]), WORKSPACE_NAMES);
  } finally {
    rmSync(dirname(output), { recursive: true, force: true });
  }
});

test("the fail-safe also emits valid JSON on the stdout channel", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--base", ZERO_SHA, "--head", "HEAD", "--github-output"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: cleanEnv(),
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.all, "true");
  assert.equal(parsed.docs_only, "false");
  assert.deepEqual(JSON.parse(parsed.packages_json), WORKSPACE_NAMES);
});

test("an unresolvable base still exits 1 under --strict", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--base", ZERO_SHA, "--head", "HEAD", "--github-output", "--strict"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: cleanEnv(),
  });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /unresolvable base ref/);
});

test("packages_json in \$GITHUB_OUTPUT lists the full workspace set for --all", () => {
  const output = join(mkdtempSync(join(tmpdir(), "affected-all-json-")), "github-output");
  try {
    const run = spawnSync(process.execPath, [SCRIPT, "--all", "--github-output"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...cleanEnv(), GITHUB_OUTPUT: output },
    });
    assert.equal(run.status, 0, run.stderr);
    const text = readFileSync(output, "utf8");
    assert.match(text, /^packages<<__AFFECTED_EOF__$/m);
    const json = /^packages_json=(.*)$/m.exec(text);
    assert.ok(json, text);
    assert.deepEqual(JSON.parse(json[1]), WORKSPACE_NAMES);
  } finally {
    rmSync(dirname(output), { recursive: true, force: true });
  }
});

test("an empty selection is recognised as empty", () => {
  assert.equal(isEmptySelection(select([])), true);
  assert.equal(isEmptySelection(select(["packages/audio-normalizer/background.js"])), false);
  assert.equal(isEmptySelection(select(["scripts/affected.mjs"])), false);
  assert.equal(isEmptySelection(select(["README.md"])), false);
});

test("github output fails open to all when no files changed", () => {
  const real = discoverWorkspaces(REPO_ROOT);
  const resolved = githubSelection(select([]), real);
  assert.equal(resolved.message, "affected: no changed files; failing safe to all");
  assert.equal(resolved.selection.all, true);
  assert.equal(resolved.selection.root, true);
  assert.equal(resolved.selection.docsOnly, false);
  const emitted = selectionOutput(resolved.selection);
  assert.equal(emitted.all, "true");
  assert.deepEqual(JSON.parse(emitted.packages_json), WORKSPACE_NAMES);
});

test("github output keeps a non-empty selection untouched", () => {
  const real = discoverWorkspaces(REPO_ROOT);
  const found = selectFromFiles(["packages/audio-normalizer/background.js"], real);
  const resolved = githubSelection(found, real);
  assert.equal(resolved.message, "");
  assert.deepEqual(resolved.selection, found);
  assert.deepEqual(JSON.parse(selectionOutput(resolved.selection).packages_json), ["audio-normalizer"]);
});

test("the all selection carries every workspace name", () => {
  const emitted = selectionOutput(allSelection(discoverWorkspaces(REPO_ROOT)));
  assert.equal(emitted.all, "true");
  assert.equal(emitted.root, "true");
  assert.equal(emitted.docs_only, "false");
  assert.deepEqual(JSON.parse(emitted.packages_json), WORKSPACE_NAMES);
});

test("T1 deletion of a package file selects that package", () => {
  const { fixture, git } = makeGitFixture();
  try {
    assert.equal(git(["rm", "-q", "packages/audio-normalizer/background.js"]).status, 0);
    assert.equal(git(["commit", "-qm", "delete package file"]).status, 0);
    const run = runCli(["--base", "HEAD~1", "--github-output"], fixture);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.docs_only, "false");
    assert.equal(parsed.packages, "audio-normalizer");
    assert.deepEqual(JSON.parse(parsed.packages_json), ["audio-normalizer"]);

    assert.equal(git(["rm", "-q", "README.md"]).status, 0);
    assert.equal(git(["commit", "-qm", "delete docs"]).status, 0);
    const docsRun = runCli(["--base", "HEAD~1", "--github-output"], fixture);
    assert.equal(docsRun.status, 0, docsRun.stderr);
    const docsParsed = JSON.parse(docsRun.stdout);
    assert.equal(docsParsed.docs_only, "true");
    assert.deepEqual(JSON.parse(docsParsed.packages_json), []);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("T2 deletion plus docs edit is not docs-only and selects the package", () => {
  const { fixture, git } = makeGitFixture();
  try {
    assert.equal(git(["rm", "-q", "packages/audio-normalizer/background.js"]).status, 0);
    writeFileSync(join(fixture, "README.md"), "# fixture changed\n");
    assert.equal(git(["add", "-A"]).status, 0);
    assert.equal(git(["commit", "-qm", "delete package file and edit docs"]).status, 0);
    const run = runCli(["--base", "HEAD~1", "--github-output"], fixture);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.docs_only, "false");
    assert.deepEqual(JSON.parse(parsed.packages_json), ["audio-normalizer"]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("T3 buildCommands for all with root runs test then test:scripts", () => {
  assert.deepEqual(buildCommands({ all: true, root: true, docsOnly: false, packages: WORKSPACE_NAMES }), [
    ["bun", ["run", "test"]],
    ["bun", ["run", "test:scripts"]],
  ]);
  assert.deepEqual(buildCommands({ all: true, root: false, docsOnly: false, packages: WORKSPACE_NAMES }), [["bun", ["run", "test"]]]);
  assert.equal(allSelection(WS).root, true);
  assert.equal(allSelection(WS).all, true);
});

test("T4 empty selection with --run refuses to report success", () => {
  const { fixture } = makeGitFixture();
  try {
    const emptyRun = runCli(["--base", "HEAD", "--run"], fixture);
    assert.equal(emptyRun.status, 1, emptyRun.stderr);
    assert.match(emptyRun.stderr, /affected: nothing selected; refusing to report success/);

    writeFileSync(join(fixture, "README.md"), "# fixture docs change\n");
    const docsRun = runCli(["--base", "HEAD", "--run"], fixture);
    assert.equal(docsRun.status, 0, docsRun.stderr);
    assert.match(docsRun.stderr, /affected: docs-only; nothing to run/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("T5 GITHUB_OUTPUT write failure exits 1", () => {
  const fixture = mkdtempSync(join(tmpdir(), "affected-write-fail-"));
  try {
    const output = join(fixture, "no-such-dir", "github-output");
    const run = runCli(["--all", "--github-output"], REPO_ROOT, { GITHUB_OUTPUT: output });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /failed to write GITHUB_OUTPUT/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("T6 malformed root manifest fails safe to a coherent all+root tuple", () => {
  const { fixture } = makeGitFixture();
  try {
    writeFileSync(join(fixture, "package.json"), "{ not json\n");
    const run = runCli(["--base", "HEAD", "--github-output"], fixture);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /workspace list unavailable/);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.all, "true");
    assert.equal(parsed.root, "true");
    assert.equal(parsed.docs_only, "false");
    assert.equal(parsed.packages, "");
    assert.deepEqual(JSON.parse(parsed.packages_json), []);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("T7 scope guard canonicalizes bad tuples and preserves valid ones", () => {
  const doc = loadCi();
  const steps = doc.jobs.scope.steps;
  const guardStep = steps.find((step) => step.name === "Fail-open scope guard");
  assert.ok(guardStep, "guard step missing");
  const runBody = guardStep.run;
  assert.equal(runBody.includes("--run"), false);
  const marker = "<<'NODE'\n";
  const start = runBody.indexOf(marker);
  assert.ok(start >= 0, runBody);
  const codeStart = start + marker.length;
  const codeEnd = runBody.lastIndexOf("\nNODE");
  assert.ok(codeEnd > codeStart, runBody);
  const guardCode = runBody.slice(codeStart, codeEnd);
  assert.equal(guardCode.includes("--run"), false);

  const dir = mkdtempSync(join(tmpdir(), "affected-guard-"));
  try {
    const guardPath = join(dir, "guard.mjs");
    writeFileSync(guardPath, guardCode);
    const tuple = ({ all, root, docsOnly, packages }) =>
      [
        "packages<<__AFFECTED_EOF__",
        ...packages,
        "__AFFECTED_EOF__",
        `all=${all}`,
        `root=${root}`,
        `docs_only=${docsOnly}`,
        `packages_json=${JSON.stringify(packages)}`,
        "",
      ].join("\n");
    const parseOut = (text) => {
      const heredoc = /^packages<<([^\n]+)\n([\s\S]*?)^\1$/m.exec(text);
      const jsonLine = /^packages_json=(.*)$/m.exec(text);
      assert.ok(heredoc, text);
      assert.ok(jsonLine, text);
      const bodyText = heredoc[2].replace(/\n$/, "");
      return {
        packages: bodyText === "" ? [] : bodyText.split("\n"),
        all: /^all=(.*)$/m.exec(text)?.[1],
        root: /^root=(.*)$/m.exec(text)?.[1],
        docs_only: /^docs_only=(.*)$/m.exec(text)?.[1],
        packages_json: JSON.parse(jsonLine[1]),
      };
    };
    const runGuard = (outputPath, content) => {
      if (content !== null) writeFileSync(outputPath, content);
      return spawnSync(process.execPath, [guardPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...cleanEnv(), GITHUB_OUTPUT: outputPath },
      });
    };

    const docsTuple = tuple({ all: "false", root: "false", docsOnly: "true", packages: [] });
    const docsOut = join(dir, "docs-out");
    let run = runGuard(docsOut, docsTuple);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(docsOut, "utf8"), docsTuple);

    const allRootTuple = tuple({ all: "true", root: "true", docsOnly: "false", packages: WORKSPACE_NAMES });
    const allRootOut = join(dir, "all-root-out");
    run = runGuard(allRootOut, allRootTuple);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(allRootOut, "utf8"), allRootTuple);

    const partial = "all=false\nroot=false\ndocs_only=true\n";
    const partialOut = join(dir, "partial-out");
    run = runGuard(partialOut, partial);
    assert.equal(run.status, 0, run.stderr);
    let parsed = parseOut(readFileSync(partialOut, "utf8"));
    assert.equal(parsed.all, "true");
    assert.equal(parsed.root, "true");
    assert.equal(parsed.docs_only, "false");
    assert.deepEqual(parsed.packages, WORKSPACE_NAMES);
    assert.deepEqual(parsed.packages_json, WORKSPACE_NAMES);

    const conflict = tuple({ all: "true", root: "false", docsOnly: "true", packages: WORKSPACE_NAMES });
    const conflictOut = join(dir, "conflict-out");
    run = runGuard(conflictOut, conflict);
    assert.equal(run.status, 0, run.stderr);
    parsed = parseOut(readFileSync(conflictOut, "utf8"));
    assert.equal(parsed.all, "true");
    assert.equal(parsed.root, "true");
    assert.equal(parsed.docs_only, "false");
    assert.deepEqual(parsed.packages_json, WORKSPACE_NAMES);

    const emptyTuple = tuple({ all: "false", root: "false", docsOnly: "false", packages: [] });
    const emptyOut = join(dir, "empty-out");
    run = runGuard(emptyOut, emptyTuple);
    assert.equal(run.status, 0, run.stderr);
    parsed = parseOut(readFileSync(emptyOut, "utf8"));
    assert.equal(parsed.all, "true");
    assert.equal(parsed.root, "true");
    assert.equal(parsed.docs_only, "false");
    assert.deepEqual(parsed.packages, WORKSPACE_NAMES);
    assert.deepEqual(parsed.packages_json, WORKSPACE_NAMES);

    const emergencyTuple = tuple({ all: "true", root: "true", docsOnly: "false", packages: [] });
    const emergencyOut = join(dir, "emergency-out");
    run = runGuard(emergencyOut, emergencyTuple);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(emergencyOut, "utf8"), emergencyTuple);

    const missingOut = join(dir, "no-such-dir", "github-output");
    run = runGuard(missingOut, null);
    assert.equal(run.status, 1, run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T8 scope step dispatches on empty BASE and uses --base otherwise", () => {
  const doc = loadCi();
  const step = doc.jobs.scope.steps.find((entry) => entry.id === "scope");
  assert.ok(step, "scope step missing");
  assert.equal(step["continue-on-error"], true);
  assert.ok(step.run.includes('--base "$BASE"'), step.run);
  assert.ok(step.run.includes("--all"), step.run);
  assert.ok(step.run.includes("--github-output"), step.run);
  assert.equal(step.run.includes("--run"), false);
});
