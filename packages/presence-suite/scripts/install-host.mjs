#!/usr/bin/env node
/**
 * One job: install the native messaging host for Presence Suite (Chrome, Edge, Brave).
 *
 *   node scripts/install-host.mjs [--check] [--json]
 *
 * `--check` verifies without writing. Every registry write is a `reg add` child
 * process; every verification reads the key's default value back.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { REPO_ROOT, deriveIdFromManifest } from './extension-key.mjs';

const execFileAsync = promisify(execFile);

export const HOST_NAME = 'com.nathwn12.presence_suite';
export const INSTALL_DIR_NAME = 'presence_suite';

/** Fixed runnable payload, copied into the install dir with its layout intact. */
export const PAYLOAD = Object.freeze([
  'native/host.mjs',
  'native/arrpc.mjs',
  'native/ipc.mjs',
  'native/native-framing.mjs',
  'config.js',
  'bridge-status.js',
  'package.json',
]);
/** Minimal module marker so the app-local payload loads without a type warning. */
export const HOST_PACKAGE_JSON = '{"type":"module"}\n';
/** Launcher target, resolved from the launcher's own directory by cmd.exe. */
export const HOST_SCRIPT_REL = 'native\\host.mjs';

/** Stable runtime location shared with setup.ps1. No unzip-folder path survives. */
export const HOSTS_DIR_NAME = 'presence-hosts';
export const NODE_EXE_NAME = 'node.exe';
export const STABLE_NODE_REL = `${HOSTS_DIR_NAME}/${NODE_EXE_NAME}`;
export const NODE_EXE_SHA256 = '14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623';

export function stableNodePath({ localAppData = process.env.LOCALAPPDATA } = {}) {
  if (typeof localAppData !== 'string' || localAppData.length === 0) {
    throw new Error('LOCALAPPDATA is not set');
  }
  return path.join(localAppData, HOSTS_DIR_NAME, NODE_EXE_NAME);
}

export function isInside(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  const rel = path.relative(base, full);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Lexical containment is not enough on Windows: a junction can redirect a
 * path outside LocalAppData while its spelling stays inside. Walk every
 * existing segment, reject reparse points, and confirm the resolved ancestor
 * still lives under the resolved LocalAppData root.
 */
export function assertContainedPath(root, target, label) {
  if (!isInside(root, target)) throw new Error(`${label} escapes LocalAppData: ${target}`);
  const realRoot = realpathSync(path.resolve(root));
  let cursor = path.resolve(root);
  const segments = path.relative(cursor, path.resolve(target)).split(path.sep).filter(Boolean);
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`${label} uses a reparse point: ${cursor}`);
    }
    const real = realpathSync(cursor);
    if (!isInside(realRoot, real)) {
      throw new Error(`${label} escapes LocalAppData via realpath: ${cursor} -> ${real}`);
    }
  }
  return path.resolve(target);
}

/**
 * Create a directory tree one segment at a time and compare each real path
 * with its spelled path. A junction can appear after an earlier validation;
 * this check catches it before any file is written into that directory.
 */
export async function ensureSafeDirectory(root, dir, label, created = []) {
  const lexicalRoot = path.resolve(root);
  const realRoot = realpathSync(lexicalRoot);
  const target = path.resolve(dir);
  const relative = path.relative(lexicalRoot, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes LocalAppData: ${dir}`);
  }
  // Anchor at the resolved root: a junction above LocalAppData is resolved and
  // accepted. Only reparse points at or below the suite's paths are refused.
  let expected = realRoot;
  let lexical = lexicalRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    expected = path.join(expected, segment);
    lexical = path.join(lexical, segment);
    try {
      await mkdir(lexical);
      created.push(lexical);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = lstatSync(lexical);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`${label} directory is not a real directory: ${lexical}`);
    }
    const real = realpathSync(lexical);
    if (real.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`${label} directory realpath mismatch: ${lexical} -> ${real}`);
    }
  }
  return created;
}

let tempCounter = 0;
function tempPathFor(target) {
  tempCounter += 1;
  return path.join(path.dirname(target), `.presence-tmp-${process.pid}-${tempCounter}`);
}

async function discard(file) {
  try { await rm(file, { force: true }); } catch { /* already gone */ }
}

/**
 * Write to a unique temp name in the destination folder, verify that temp
 * file's real path, rename, then verify the final file's real path. A parent
 * swapped between the checks cannot produce ok:true with a file outside the
 * resolved LocalAppData root, and every failure removes what this call wrote.
 * This is not immunity to a concurrent process with the same user rights:
 * such a process can already replace the installed host.
 */
async function safeWrite(root, target, label, write, onPhase = () => {}, created = []) {
  assertContainedPath(root, target, label);
  await ensureSafeDirectory(root, path.dirname(target), `${label} parent`, created);
  assertContainedPath(root, target, label);
  const realRoot = realpathSync(path.resolve(root));
  const temp = tempPathFor(target);
  let renamed = false;
  try {
    await onPhase('beforeTempWrite', temp);
    await write(temp);
    await onPhase('afterTempWrite', temp);
    const realTemp = realpathSync(temp);
    if (!isInside(realRoot, realTemp)) {
      throw new Error(`${label} temp file escapes LocalAppData: ${temp} -> ${realTemp}`);
    }
    await onPhase('beforeRename', temp);
    await rename(temp, target);
    renamed = true;
    await onPhase('afterRename', target);
    const realFinal = realpathSync(target);
    if (!isInside(realRoot, realFinal)) {
      throw new Error(`${label} final file escapes LocalAppData: ${target} -> ${realFinal}`);
    }
    return created;
  } catch (error) {
    await discard(temp);
    if (renamed) await discard(target);
    throw error;
  }
}
export const REGISTRY_ROOTS = Object.freeze([
  { label: 'Chrome', key: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts' },
  { label: 'Edge', key: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts' },
  { label: 'Brave', key: 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts' },
]);

/** Default registry runner: one `reg` child process, no shell. */
export const REG_TIMEOUT_MS = 10_000;

/** A hung reg.exe is a named error, never an unbounded wait. */
export function regError(args, error) {
  const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT';
  const wrapped = timedOut
    ? new Error(`reg ${args[0]} timed out after ${REG_TIMEOUT_MS} ms`)
    : new Error(
        `reg ${args[0]} failed (${error?.code ?? 'unknown'}): ${
          String(error?.stderr || error?.stdout || error?.message || 'unknown').trim().split('\n')[0]
        }`,
      );
  wrapped.name = timedOut ? 'RegTimeoutError' : 'Error';
  wrapped.code = timedOut ? 'REG_TIMEOUT' : (typeof error?.code === 'number' ? error.code : null);
  wrapped.stdout = (error?.stdout ?? '').toString();
  return wrapped;
}

export async function defaultExec(args) {
  try {
    const { stdout, stderr } = await execFileAsync('reg', args, { windowsHide: true, timeout: REG_TIMEOUT_MS });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    throw regError(args, error);
  }
}

export function installPaths({ root = REPO_ROOT, localAppData = process.env.LOCALAPPDATA } = {}) {
  if (typeof localAppData !== 'string' || localAppData.length === 0) {
    throw new Error('LOCALAPPDATA is not set');
  }
  const dir = path.join(localAppData, INSTALL_DIR_NAME);
  const node = stableNodePath({ localAppData });
  assertContainedPath(localAppData, dir, 'install dir');
  assertContainedPath(localAppData, node, 'portable node');
  return {
    dir,
    cmd: path.join(dir, 'host.cmd'),
    manifest: path.join(dir, 'host-manifest.json'),
    node,
    nodeSource: process.execPath,
  };
}

export function payloadFiles({ root, dir }) {
  return PAYLOAD.map((rel) => {
    const segments = rel.split('/');
    return { rel, source: path.join(root, ...segments), dest: path.join(dir, ...segments) };
  });
}

export function buildHostCmd() {
  // cmd.exe decodes batch bytes in the OEM code page. Keep the file ASCII-only
  // and resolve both targets from %~dp0 at launch time.
  const node = `"%~dp0..\\${HOSTS_DIR_NAME}\\${NODE_EXE_NAME}"`;
  return `@echo off\r\nrem Chrome native messaging host for presence-suite\r\nset "NODE_OPTIONS="\r\n${node} "%~dp0${HOST_SCRIPT_REL}" %*\r\n`;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** The shared runtime may only be installed from the pinned release bytes. */
export async function assertPinnedNode(source) {
  if (!existsSync(source)) throw new Error(`Node source is missing: ${source}`);
  const hash = await sha256File(source);
  if (hash !== NODE_EXE_SHA256) {
    throw new Error(`manual Node source sha256 ${hash} is not the pinned runtime ${NODE_EXE_SHA256}`);
  }
  return hash;
}

/** Copy the pinned Node to the stable path and verify the bytes after the copy. */
export async function copyStableNode({ source, target, localAppData, onPhase = () => {}, created = [] }) {
  assertContainedPath(localAppData, target, 'portable node');
  const sourceHash = await assertPinnedNode(source);
  if (path.resolve(source) === path.resolve(target)) {
    assertContainedPath(localAppData, target, 'portable node');
    return { hash: sourceHash, created: [] };
  }
  await safeWrite(localAppData, target, 'portable node', async (validated) => {
    await copyFile(source, validated);
  }, onPhase, created);
  const targetHash = await sha256File(target);
  if (targetHash !== sourceHash) {
    throw new Error(`copied node.exe failed hash readback (expected ${sourceHash}, got ${targetHash}): ${target}`);
  }
  return { hash: targetHash, created };
}

export function buildHostManifest({ hostPath, extensionId }) {
  return {
    name: HOST_NAME,
    description: 'Presence Suite native messaging host',
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
}

export function registryAddArgs(key, manifestPath) {
  return ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'];
}

export function registryQueryArgs(key) {
  return ['query', key, '/ve'];
}

export function registryDeleteArgs(key) {
  return ['delete', key, '/f'];
}

async function checkFile(label, filePath) {
  if (!existsSync(filePath)) return { name: label, ok: false, detail: `missing ${filePath}` };
  return { name: label, ok: true, detail: filePath };
}

async function copyPayload({ root, dir, localAppData, onPhase = () => {}, created = [] }) {
  const copied = [];
  for (const { rel, source, dest } of payloadFiles({ root, dir })) {
    await safeWrite(localAppData, dest, `payload ${rel}`, async (validated) => {
      if (rel === 'package.json') await writeFile(validated, HOST_PACKAGE_JSON, 'utf8');
      else await copyFile(source, validated);
    }, onPhase, created);
    copied.push({ name: `copy ${rel}`, ok: true, detail: dest });
  }
  return { copied, created };
}

async function checkPayload({ dir }) {
  const checks = [];
  for (const rel of PAYLOAD) {
    checks.push(await checkFile(`payload ${rel}`, path.join(dir, ...rel.split('/'))));
  }
  return checks;
}

async function checkLauncher({ cmd }) {
  let content;
  try {
    content = await readFile(cmd, 'utf8');
  } catch (error) {
    return { name: 'host.cmd self-contained', ok: false, detail: error.message };
  }
  const launcher = `"%~dp0..\\${HOSTS_DIR_NAME}\\${NODE_EXE_NAME}"`;
  const scriptTarget = `%~dp0${HOST_SCRIPT_REL}`;
  const problems = [];
  if (!content.includes(scriptTarget)) {
    problems.push('script target does not resolve from host.cmd');
  }
  if (!content.includes(launcher)) {
    problems.push('launcher does not use the stable portable Node');
  }
  if (/[A-Za-z]:[\\/]/i.test(content)) {
    problems.push('launcher names an absolute path');
  }
  if (/[^\x00-\x7F]/.test(content)) {
    problems.push('launcher is not ASCII-only');
  }
  return problems.length === 0
    ? { name: 'host.cmd self-contained', ok: true, detail: `${launcher} ${scriptTarget}` }
    : { name: 'host.cmd self-contained', ok: false, detail: problems.join(', ') };
}

async function checkManifest(paths, extensionId) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(paths.manifest, 'utf8'));
  } catch (error) {
    return { name: 'host-manifest.json', ok: false, detail: error.message };
  }
  const problems = [];
  if (manifest.name !== HOST_NAME) problems.push(`name=${manifest.name}`);
  if (manifest.type !== 'stdio') problems.push(`type=${manifest.type}`);
  if (manifest.path !== paths.cmd) problems.push(`path=${manifest.path}`);
  const origin = `chrome-extension://${extensionId}/`;
  if (!Array.isArray(manifest.allowed_origins) || !manifest.allowed_origins.includes(origin)) {
    problems.push(`allowed_origins=${JSON.stringify(manifest.allowed_origins)}`);
  }
  return problems.length === 0
    ? { name: 'host-manifest.json', ok: true, detail: origin }
    : { name: 'host-manifest.json', ok: false, detail: problems.join(', ') };
}

export async function verifyHost({ paths, extensionId, exec = defaultExec }) {
  const checks = [];
  checks.push(await checkFile('host.cmd', paths.cmd));
  checks.push(await checkFile('stable Node', paths.node));
  checks.push(await checkManifest(paths, extensionId));
  checks.push(await checkLauncher({ cmd: paths.cmd }));
  checks.push(...await checkPayload({ dir: paths.dir }));
  for (const root of REGISTRY_ROOTS) {
    const key = `${root.key}\\${HOST_NAME}`;
    try {
      const { stdout } = await exec(registryQueryArgs(key));
      const ok = stdout.toLowerCase().includes(paths.manifest.toLowerCase());
      checks.push({ name: `${root.label} registry`, ok, detail: ok ? key : `default value is not ${paths.manifest}` });
    } catch (error) {
      checks.push({ name: `${root.label} registry`, ok: false, detail: error.message });
    }
  }
  return checks;
}

export async function installHost(options = {}) {
  const root = options.root ?? REPO_ROOT;
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  const exec = options.exec ?? defaultExec;
  const checkOnly = options.check === true;

  const derived = deriveIdFromManifest(path.join(root, 'manifest.json'));
  if (!derived.ok) throw new Error(derived.error);
  const extensionId = derived.id;
  const paths = installPaths({ root, localAppData });
  const nodeSource = options.nodeSource ?? paths.nodeSource;

  const checks = [];
  // Test-only seams: default hooks write nothing and change no behavior.
  const onBeforeWrite = options.onBeforeWrite ?? (() => {});
  const onPhase = options.onPhase ?? (() => {});
  const createdDirs = [];
  if (!checkOnly) {
    try {
      // Refuse an unpinned runtime before any host file or registry write.
      await assertPinnedNode(nodeSource);
      await onBeforeWrite({ paths, localAppData });
      await ensureSafeDirectory(localAppData, paths.dir, 'install dir', createdDirs);
      const payload = await copyPayload({ root, dir: paths.dir, localAppData, onPhase, created: createdDirs });
      checks.push(...payload.copied);
      const node = await copyStableNode({ source: nodeSource, target: paths.node, localAppData, onPhase, created: createdDirs });
      checks.push({ name: 'copy portable Node', ok: true, detail: `${paths.node} (${node.hash.slice(0, 12)})` });
      await safeWrite(localAppData, paths.cmd, 'host.cmd', async (validated) => {
        await writeFile(validated, buildHostCmd(), 'utf8');
      }, onPhase, createdDirs);
      await safeWrite(localAppData, paths.manifest, 'host-manifest.json', async (validated) => {
        const body = `${JSON.stringify(buildHostManifest({ hostPath: paths.cmd, extensionId }), null, 2)}\n`;
        await writeFile(validated, body, 'utf8');
      }, onPhase, createdDirs);
      checks.push({ name: 'write host.cmd', ok: true, detail: paths.cmd });
      checks.push({ name: 'write host-manifest.json', ok: true, detail: paths.manifest });

      for (const slot of REGISTRY_ROOTS) {
        const key = `${slot.key}\\${HOST_NAME}`;
        try {
          await exec(registryAddArgs(key, paths.manifest));
          checks.push({ name: `register ${slot.label}`, ok: true, detail: key });
        } catch (error) {
          checks.push({ name: `register ${slot.label}`, ok: false, detail: error.message });
        }
      }
    } catch (error) {
      // A failed write strategy aborts before any success check. Directories
      // recorded at creation time are named here; directories that already
      // existed before this run are never named or deleted.
      const created = createdDirs.length ? ` (created this run: ${createdDirs.join(', ')})` : '';
      checks.push({ name: 'safe write', ok: false, detail: `${error.message}${created}` });
    }
  }

  const verified = await verifyHost({ paths, extensionId, exec });
  const all = [...checks, ...verified];
  return { ok: all.every((check) => check.ok), checks: all, paths, extensionId, payload: PAYLOAD };
}


const USAGE = `usage: node scripts/install-host.mjs [--check] [--json]

Copies the running Node to %LOCALAPPDATA%\\${STABLE_NODE_REL}, writes
%LOCALAPPDATA%\\${INSTALL_DIR_NAME}\\host.cmd + host-manifest.json and registers the
host for Chrome, Edge and Brave. --check verifies without writing.`;

function parseArgs(argv) {
  const options = { check: false, json: false, help: false };
  for (const arg of argv) {
    if (arg === '--check') options.check = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function printTable(checks) {
  for (const check of checks) {
    process.stdout.write(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}  ${check.detail ?? ''}\n`);
  }
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  let result;
  try {
    result = await installHost({ check: options.check });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: result.ok, extensionId: result.extensionId, payload: result.payload, checks: result.checks })}\n`,
    );
  } else {
    printTable(result.checks);
    process.stdout.write(`extension id: ${result.extensionId}\nhost manifest: ${result.paths.manifest}\n`);
  }
  return result.ok ? 0 : 1;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
