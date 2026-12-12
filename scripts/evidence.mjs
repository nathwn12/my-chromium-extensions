#!/usr/bin/env node
// Run a command and retain a dated Markdown receipt of its outcome:
// date, package, command, exit code, git HEAD, and the last 80 lines of
// combined stdout and stderr under docs/evidence/.
// Usage: bun scripts/evidence.mjs <package> -- <command...>
// The process exit code mirrors the command. Bad usage exits 2, and a
// command that cannot start is recorded with exit code 127.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const TAIL_LINES = 80;
const PACKAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const USAGE = [
  "evidence - run a command and retain a dated receipt under docs/evidence/",
  "",
  "Usage: bun scripts/evidence.mjs <package> -- <command...>",
  "",
  "  <package>      package name the receipt is filed under, e.g. presence-suite",
  "  <command...>   command to run, with its arguments",
  "",
  "Writes docs/evidence/<YYYY-MM-DD>-<package>.md with the date, package,",
  "command, exit code, git HEAD and the last 80 lines of output, then exits",
  "with the command's exit code.",
].join("\n");

export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { help: true };
  }
  const packageName = argv[0] ?? "";
  if (!packageName.trim()) {
    throw new Error("missing <package>");
  }
  if (!PACKAGE_RE.test(packageName) || packageName.includes("..")) {
    throw new Error(
      `invalid <package> "${packageName}" (letters, digits, dot, underscore and hyphen only, no path separators)`,
    );
  }
  if (argv[1] !== "--") {
    throw new Error("missing \"--\" before <command...>");
  }
  const command = argv.slice(2);
  if (command.length === 0 || !command[0].trim()) {
    throw new Error("missing <command...> after \"--\"");
  }
  return { help: false, packageName, command };
}

export function tailLines(text, limit = TAIL_LINES) {
  const lines = String(text).split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-limit);
}

export function formatCommand(command) {
  return command
    .map((arg) => {
      const value = String(arg);
      return /[\s"']/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
    })
    .join(" ");
}

export function gitHead(root = ROOT) {
  const run = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (run.error || run.status !== 0) return "unknown";
  return (run.stdout || "").trim() || "unknown";
}

function fenceFor(text) {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return fence;
}

export function formatReceipt({ date, packageName, command, exitCode, head, tail, note }) {
  const fence = fenceFor(tail.join("\n"));
  const lines = [
    `# Evidence receipt: ${packageName}`,
    "",
    `- Date: ${date}`,
    `- Package: ${packageName}`,
    `- Command: \`${formatCommand(command)}\``,
    `- Exit code: ${exitCode}`,
    `- Git HEAD: ${head}`,
  ];
  if (note) lines.push(`- Note: ${note}`);
  lines.push("", `## Output (last ${TAIL_LINES} lines)`, "", fence + "text");
  lines.push(...(tail.length > 0 ? tail : ["(no output)"]));
  lines.push(fence, "");
  return lines.join("\n");
}

export function runCommand(command, cwd) {
  return new Promise((resolvePromise) => {
    const output = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    let child;
    try {
      child = spawn(command[0], command.slice(1), {
        cwd,
        windowsHide: true,
        stdio: ["inherit", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ exitCode: 127, output: "", note: `failed to start: ${error.message}` });
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output.push(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output.push(chunk);
      process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      finish({ exitCode: 127, output: output.join(""), note: `failed to start: ${error.message}` });
    });
    child.on("close", (code, signal) => {
      if (signal) {
        finish({
          exitCode: 1,
          output: output.join(""),
          note: `terminated by signal ${signal}`,
        });
      } else {
        finish({ exitCode: code ?? 1, output: output.join(""), note: null });
      }
    });
  });
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`evidence: ${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE + "\n");
    return;
  }
  const date = new Date().toISOString().slice(0, 10);
  const result = await runCommand(parsed.command, ROOT);
  const receipt = formatReceipt({
    date,
    packageName: parsed.packageName,
    command: parsed.command,
    exitCode: result.exitCode,
    head: gitHead(ROOT),
    tail: tailLines(result.output),
    note: result.note,
  });
  const dir = join(ROOT, "docs", "evidence");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${date}-${parsed.packageName}.md`);
  writeFileSync(file, receipt, "utf8");
  console.error(`evidence receipt: docs/evidence/${date}-${parsed.packageName}.md`);
  process.exitCode = result.exitCode;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`evidence: ${error.message}`);
    process.exitCode = 1;
  });
}
