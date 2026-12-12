#!/usr/bin/env node
// Scope a change to affected workspaces; unknown paths select everything.

import { spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..");

export function normalizePath(value) {
  return String(value).replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function discoverWorkspaces(root = DEFAULT_ROOT) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : [];
  const found = [];
  const add = (dir) => {
    try {
      const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
      if (pkg.name) found.push({ dir, name: pkg.name });
    } catch {}
  };
  for (const raw of patterns) {
    const pattern = normalizePath(raw);
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
        if (entry.isDirectory()) add(`${parent}/${entry.name}`);
      }
    } else {
      add(pattern);
    }
  }
  return found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const DOCS = /(?:\.md$|^(?:docs\/)|(?:^|\/)(?:LICENSE|LICENCE)(?:\.md)?$)/i;
const ROOT_SCRIPTS = /^scripts\//;
const ROOT_CONFIG = /^(?:\.github\/workflows\/|package\.json$|bun\.lock(?:b)?$|tsconfig[^/]*\.json$)/;
const PKG_DIR = /^packages\/([^/]+)(?:\/|$)/;

export function mapFile(file, workspaces = []) {
  const path = normalizePath(file);
  if (!path) return { kind: "all" };
  if (DOCS.test(path)) return { kind: "docs" };
  if (ROOT_SCRIPTS.test(path)) return { kind: "root" };
  const match = PKG_DIR.exec(path);
  if (match) {
    const dir = `packages/${match[1]}`;
    if (dir === "packages/ui-kit" || dir === "packages/native-core") return { kind: "all" };
    const workspace = workspaces.find((entry) => entry.dir === dir);
    return workspace ? { kind: "package", name: workspace.name } : { kind: "all" };
  }
  if (ROOT_CONFIG.test(path)) return { kind: "all" };
  return { kind: "all" };
}

export function selectFromFiles(files, workspaces = []) {
  const paths = files.map(normalizePath).filter(Boolean);
  if (paths.length === 0) return { all: false, root: false, docsOnly: false, packages: [] };
  const buckets = paths.map((path) => mapFile(path, workspaces));
  const all = buckets.some((bucket) => bucket.kind === "all");
  const docsOnly = buckets.every((bucket) => bucket.kind === "docs");
  const root = buckets.some((bucket) => bucket.kind === "root");
  const selected = [...new Set(buckets.filter((bucket) => bucket.kind === "package").map((bucket) => bucket.name))].sort();
  return {
    all,
    root,
    docsOnly,
    packages: all ? workspaces.map((entry) => entry.name) : selected,
  };
}

export function selectionLines(selection) {
  if (selection.docsOnly) return [];
  const lines = selection.packages.slice();
  if (selection.root) lines.unshift("root");
  return lines;
}

export function buildCommands(selection) {
  if (selection.docsOnly) return [];
  if (selection.all) {
    const commands = [["bun", ["run", "test"]]];
    if (selection.root) commands.push(["bun", ["run", "test:scripts"]]);
    return commands;
  }
  const commands = [];
  if (selection.root) commands.push(["bun", ["run", "test:scripts"]]);
  for (const name of selection.packages) commands.push(["bun", ["run", "--filter", name, "test"]]);
  return commands;
}

function git(args, cwd) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (run.error || run.status !== 0) {
    const detail = run.error?.message || (run.stderr || "").trim() || `exit ${run.status}`;
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return run.stdout;
}

export function collectChangedFiles(base, head, cwd) {
  const files = new Set();
  const add = (text) => {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) files.add(normalizePath(line));
    }
  };
  add(git(["diff", "--name-only", "--diff-filter=ACMRD", `${base}...${head}`], cwd));
  add(git(["diff", "--name-only", "--diff-filter=ACMRD", "HEAD"], cwd));
  add(git(["ls-files", "--others", "--exclude-standard"], cwd));
  return [...files].sort();
}

function resolveBase(explicit, cwd) {
  if (explicit) return explicit;
  try {
    const merged = git(["merge-base", "HEAD", "origin/main"], cwd).trim();
    if (merged) return merged;
  } catch {}
  return git(["rev-parse", "HEAD~1"], cwd).trim();
}

function isUnresolvableRef(value) {
  const text = String(value ?? "").trim();
  return text === "" || /^0+$/.test(text);
}

function parseArgs(argv) {
  const args = {
    base: process.env.BASE_SHA || "",
    head: "HEAD",
    all: false,
    run: false,
    githubOutput: false,
    strict: false,
    worktree: "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--all") args.all = true;
    else if (flag === "--run") args.run = true;
    else if (flag === "--github-output") args.githubOutput = true;
    else if (flag === "--strict") args.strict = true;
    else if (flag === "--base" || flag === "--head" || flag === "--worktree") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      index += 1;
      args[flag.slice(2)] = value;
    } else {
      throw new Error(`unknown argument ${flag}`);
    }
  }
  return args;
}

export function allSelection(workspaces) {
  return { all: true, root: true, docsOnly: false, packages: workspaces.map((entry) => entry.name) };
}

export function isEmptySelection(selection) {
  return !selection.all && !selection.root && !selection.docsOnly && selection.packages.length === 0;
}

export function githubSelection(selection, workspaces) {
  if (!isEmptySelection(selection)) return { selection, message: "" };
  return { selection: allSelection(workspaces), message: "affected: no changed files; failing safe to all" };
}

function resolveScope(args, cwd, workspaces) {
  if (args.all) return allSelection(workspaces);
  const base = args.base ? args.base.trim() : resolveBase("", cwd);
  if (isUnresolvableRef(base)) {
    throw new Error(`unresolvable base ref ${JSON.stringify(String(args.base || base))}`);
  }
  const head = args.head && args.head.trim() ? args.head.trim() : "HEAD";
  if (isUnresolvableRef(head)) {
    throw new Error(`unresolvable head ref ${JSON.stringify(String(args.head || head))}`);
  }
  return selectFromFiles(collectChangedFiles(base, head, cwd), workspaces);
}

export function selectionOutput(selection) {
  const packages = Array.isArray(selection.packages) ? selection.packages : [];
  return {
    packages: packages.join("\n"),
    all: String(selection.all),
    root: String(selection.root),
    docs_only: String(selection.docsOnly),
    packages_json: JSON.stringify(packages),
  };
}

function writeGithubOutput(selection, outputPath) {
  const value = selectionOutput(selection);
  if (!outputPath) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }
  const block = [
    "packages<<__AFFECTED_EOF__",
    ...selection.packages,
    "__AFFECTED_EOF__",
    `all=${value.all}`,
    `root=${value.root}`,
    `docs_only=${value.docs_only}`,
    `packages_json=${value.packages_json}`,
    "",
  ].join("\n");
  try {
    appendFileSync(outputPath, block);
  } catch (error) {
    throw new Error(`failed to write GITHUB_OUTPUT at ${outputPath}: ${error?.message || String(error)}`);
  }
  let written;
  try {
    written = readFileSync(outputPath, "utf8");
  } catch (error) {
    throw new Error(`failed to read back GITHUB_OUTPUT at ${outputPath}: ${error?.message || String(error)}`);
  }
  if (!written.includes(block)) {
    throw new Error(`failed to write GITHUB_OUTPUT at ${outputPath}: written block not found on read-back`);
  }
}

function runSelection(selection, workspaces, cwd) {
  if (selection.docsOnly) {
    process.stderr.write("affected: docs-only; nothing to run\n");
    return 0;
  }
  const commands = buildCommands(selection, workspaces);
  if (commands.length === 0) {
    process.stderr.write("affected: nothing selected; refusing to report success\n");
    return 1;
  }
  for (const [binary, args] of commands) {
    const label = `${binary} ${args.join(" ")}`;
    process.stderr.write(`affected: running ${label}\n`);
    const run = spawnSync(binary, args, { cwd, stdio: "inherit", windowsHide: true });
    if (run.error || run.status !== 0) {
      process.stderr.write(`affected: failed: ${label}\n`);
      return run.status && run.status !== 0 ? run.status : 1;
    }
  }
  return 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = args.worktree ? resolve(args.worktree) : process.cwd();

  if (args.githubOutput) {
    let selection;
    try {
      const workspaces = discoverWorkspaces(cwd);
      const resolved = githubSelection(resolveScope(args, cwd, workspaces), workspaces);
      selection = resolved.selection;
      if (resolved.message) process.stderr.write(`${resolved.message}\n`);
    } catch (error) {
      if (args.strict) throw error;
      process.stderr.write(`affected: scope resolution failed (${error.message}); failing safe to all\n`);
      let workspaces = [];
      let workspaceError = "";
      try {
        workspaces = discoverWorkspaces(cwd);
      } catch (discoverError) {
        workspaceError = discoverError?.message || String(discoverError);
      }
      if (workspaceError) {
        process.stderr.write(`affected: workspace list unavailable (${workspaceError}); failing safe to all with no package names\n`);
        selection = allSelection([]);
      } else {
        selection = allSelection(workspaces);
      }
    }
    writeGithubOutput(selection, process.env.GITHUB_OUTPUT || "");
    return 0;
  }

  const workspaces = discoverWorkspaces(cwd);
  const selection = resolveScope(args, cwd, workspaces);
  if (args.run) return runSelection(selection, workspaces, cwd);
  for (const line of selectionLines(selection)) process.stdout.write(`${line}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`affected: ${error.message}\n`);
    process.exitCode = 1;
  }
}
