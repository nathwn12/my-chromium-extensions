import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT } from '../scripts/extension-key.mjs';
import {
  HOSTS_DIR_NAME,
  INSTALL_DIR_NAME,
  NODE_EXE_SHA256,
  assertContainedPath,
  buildHostCmd,
  copyStableNode,
  installHost,
  isInside,
  stableNodePath,
  verifyHost,
} from '../scripts/install-host.mjs';
import { EXTENSION_DIR_NAME, inspectHost, removeHost } from '../scripts/uninstall-host.mjs';

const FIXTURE_ENV = 'MY_CHROMIUM_EXTENSIONS_NODE_FIXTURE';
const tempRoots = [];
function freshTemp(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function pinnedFixture(t) {
  if (process.platform !== 'win32') {
    t.skip('Windows junction and launcher behavior is platform-specific');
    return null;
  }
  const raw = process.env[FIXTURE_ENV];
  if (!raw) {
    t.skip(`set ${FIXTURE_ENV} to the pinned runtime for the real install tests`);
    return null;
  }
  const file = path.resolve(raw);
  assert.ok(existsSync(file) && statSync(file).isFile(), `${FIXTURE_ENV} is not a file: ${file}`);
  assert.equal(sha256(file), NODE_EXE_SHA256, `${FIXTURE_ENV} is not the pinned runtime`);
  return file;
}

function manifestFor(localAppData) {
  return path.join(localAppData, INSTALL_DIR_NAME, 'host-manifest.json');
}

function fakeExec(manifestPath) {
  const deleted = new Set();
  return async (args) => {
    const [operation, key] = args;
    if (operation === 'delete') {
      deleted.add(key);
      return { stdout: '', stderr: '' };
    }
    if (operation === 'query') {
      if (deleted.has(key)) throw new Error('not found');
      return { stdout: `${manifestPath}\n`, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
}

async function installPinned(t, localAppData) {
  const source = pinnedFixture(t);
  if (!source) return null;
  const result = await installHost({ root: REPO_ROOT, localAppData, nodeSource: source, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  return { result, source };
}

function installState(dir, packageName = 'presence-suite', installDir = EXTENSION_DIR_NAME) {
  mkdirSync(dir, { recursive: true });
  const state = { format: 1, package: packageName, installDir, files: {}, manifestHash: '' };
  writeFileSync(path.join(dir, '.install-state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

function snapshot(root) {
  const lines = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else lines.push(`${path.relative(root, full)}:${sha256(full)}`);
    }
  };
  walk(root);
  return lines.sort().join('\n');
}

test('launcher is ASCII-only, CRLF, and resolves both targets from its own folder', () => {
  const cmd = buildHostCmd();
  assert.equal(/[^\x00-\x7F]/.test(cmd), false, 'batch content must be ASCII-only');
  assert.equal(cmd.replace(/\r\n/g, '').includes('\n'), false, 'every line must end in CRLF');
  assert.match(cmd, /"%~dp0\.\.\\presence-hosts\\node\.exe" "%~dp0native\\host\.mjs" %\*/);
  assert.doesNotMatch(cmd, /[A-Za-z]:[\\/]/, 'no absolute path may be embedded');
});

test('manual route copies the pinned Node to the stable path and verifies the copy', async (t) => {
  const localAppData = path.join(freshTemp('ps-hardening local '), 'Local App Data');
  mkdirSync(localAppData, { recursive: true });
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  const stable = stableNodePath({ localAppData });
  assert.equal(sha256(stable), NODE_EXE_SHA256);
  assert.ok(installed.result.checks.some((check) => check.name === 'copy portable Node' && check.ok));
  const cmd = readFileSync(installed.result.paths.cmd, 'utf8');
  assert.ok(!cmd.includes(path.dirname(installed.source)), 'the unzip folder survived in the launcher');
  assert.ok(!cmd.includes(localAppData), 'an absolute LOCALAPPDATA path survived in the launcher');
  assert.match(cmd, /"%~dp0\.\.\\presence-hosts\\node\.exe"/);
  const checks = await verifyHost({ paths: installed.result.paths, extensionId: installed.result.extensionId, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(checks.find((check) => check.name === 'host.cmd self-contained')?.ok, true);
});

test('manual route keeps the launcher ASCII-only under a non-ASCII LOCALAPPDATA', async (t) => {
  const localAppData = path.join(freshTemp('ps-hardening-'), 'Ünicode ÀppData');
  mkdirSync(localAppData, { recursive: true });
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  const bytes = readFileSync(installed.result.paths.cmd);
  assert.equal([...bytes].every((byte) => byte < 0x80), true);
  assert.equal(sha256(stableNodePath({ localAppData })), NODE_EXE_SHA256);
});

test('launcher check refuses an absolute Node path', async (t) => {
  const localAppData = freshTemp('ps-hardening-');
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  writeFileSync(installed.result.paths.cmd, buildHostCmd().replace('%~dp0..\\presence-hosts\\node.exe', 'C:\\foreign\\node.exe'));
  const checks = await verifyHost({ paths: installed.result.paths, extensionId: installed.result.extensionId, exec: fakeExec(manifestFor(localAppData)) });
  const launcher = checks.find((check) => check.name === 'host.cmd self-contained');
  assert.equal(launcher?.ok, false);
  assert.match(launcher.detail, /absolute path|stable portable Node/);
});

test('manual route refuses an unpinned Node source before writing anything', async () => {
  const localAppData = freshTemp('ps-hardening-');
  const unpinned = path.join(freshTemp('ps-unpinned-'), 'node.exe');
  writeFileSync(unpinned, 'not the pinned runtime\n');
  const result = await installHost({ root: REPO_ROOT, localAppData, nodeSource: unpinned, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, false);
  const failed = result.checks.find((check) => check.name === 'safe write');
  assert.equal(failed?.ok, false);
  assert.match(failed.detail, /not the pinned runtime/);
  assert.equal(existsSync(path.join(localAppData, INSTALL_DIR_NAME)), false, 'host dir was created before the pin check');
  assert.equal(existsSync(path.join(localAppData, HOSTS_DIR_NAME, 'node.exe')), false, 'unpinned runtime was copied');
  assert.equal(existsSync(path.join(localAppData, INSTALL_DIR_NAME, 'host.cmd')), false);
});

test('copyStableNode rejects a missing source and a lexical escape', async () => {
  const localAppData = freshTemp('ps-hardening-');
  const outside = path.join(freshTemp('ps-outside-'), 'node.exe');
  await assert.rejects(
    copyStableNode({ source: path.join(localAppData, 'missing.exe'), target: path.join(localAppData, HOSTS_DIR_NAME, 'node.exe'), localAppData }),
    /Node source is missing/,
  );
  await assert.rejects(
    copyStableNode({ source: outside, target: outside, localAppData }),
    /escapes LocalAppData/,
  );
  assert.equal(isInside(localAppData, path.join(localAppData, '..', 'foreign')), false);
  assert.equal(isInside(localAppData, localAppData), false);
});

test('a junction in the hosts folder blocks install before any write', async (t) => {
  const localAppData = freshTemp('ps-junction-root-');
  const outside = freshTemp('ps-junction-outside-');
  symlinkSync(outside, path.join(localAppData, HOSTS_DIR_NAME), 'junction');
  assert.throws(
    () => assertContainedPath(localAppData, stableNodePath({ localAppData }), 'portable node'),
    /reparse point|escapes LocalAppData/,
  );
  const source = pinnedFixture(t);
  if (!source) return;
  await assert.rejects(
    installHost({ root: REPO_ROOT, localAppData, nodeSource: source, exec: fakeExec(manifestFor(localAppData)) }),
    /reparse point|escapes LocalAppData/,
  );
  assert.equal(existsSync(path.join(outside, 'node.exe')), false, 'install wrote through the junction');
  assert.equal(existsSync(path.join(outside, HOSTS_DIR_NAME)), false);
});

test('a junction in the hosts folder blocks uninstall before any delete', async () => {
  const localAppData = freshTemp('ps-junction-uninstall-');
  const outside = freshTemp('ps-junction-outside-');
  const foreign = path.join(outside, 'node.exe');
  writeFileSync(foreign, 'foreign runtime\n');
  symlinkSync(outside, path.join(localAppData, HOSTS_DIR_NAME), 'junction');
  const result = await removeHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, false);
  const preflight = result.checks.find((check) => check.name === 'uninstall preflight');
  assert.equal(preflight?.ok, false);
  assert.match(preflight.detail, /reparse point|escapes LocalAppData/);
  assert.equal(existsSync(foreign), true, 'uninstall deleted through the junction');
  assert.equal(readFileSync(foreign, 'utf8'), 'foreign runtime\n');
});

test('uninstall removes the suite folder and extension dir but keeps the shared runtime', async (t) => {
  const localAppData = freshTemp('ps-hardening-');
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  const extensionDir = path.join(localAppData, EXTENSION_DIR_NAME);
  installState(extensionDir);
  const foreignDir = path.join(localAppData, 'presence_suite-foreign');
  mkdirSync(foreignDir, { recursive: true });
  writeFileSync(path.join(foreignDir, 'keep.txt'), 'keep');
  const foreignNodeSibling = path.join(localAppData, HOSTS_DIR_NAME, 'foreign.txt');
  writeFileSync(foreignNodeSibling, 'keep');

  const result = await removeHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(existsSync(path.join(localAppData, INSTALL_DIR_NAME)), false);
  assert.equal(existsSync(extensionDir), false, 'the suite extension dir was not removed');
  assert.equal(existsSync(stableNodePath({ localAppData })), true, 'the shared runtime was deleted');
  assert.equal(sha256(stableNodePath({ localAppData })), NODE_EXE_SHA256);
  assert.ok(result.checks.some((check) => check.name === 'shared Node kept' && check.ok));
  assert.equal(existsSync(foreignDir), true, 'a foreign directory was removed');
  assert.equal(existsSync(foreignNodeSibling), true, 'a foreign sibling file was removed');
});

test('a foreign file at the shared Node path survives uninstall', async () => {
  const localAppData = freshTemp('ps-foreign-node-');
  const node = stableNodePath({ localAppData });
  mkdirSync(path.dirname(node), { recursive: true });
  writeFileSync(node, 'foreign runtime bytes\n');
  installState(path.join(localAppData, EXTENSION_DIR_NAME));

  const result = await removeHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(readFileSync(node, 'utf8'), 'foreign runtime bytes\n', 'a foreign runtime was deleted');
  assert.equal(existsSync(path.join(localAppData, EXTENSION_DIR_NAME)), false, 'the suite extension dir was not removed');
});

test('a runtime used by another registered host survives uninstall', async () => {
  const localAppData = freshTemp('ps-shared-host-');
  const node = stableNodePath({ localAppData });
  mkdirSync(path.dirname(node), { recursive: true });
  writeFileSync(node, 'pinned runtime bytes\n');
  const before = sha256(node);
  const otherHostDir = path.join(localAppData, 'crunchy_presence');
  mkdirSync(otherHostDir, { recursive: true });
  const otherLauncher = path.join(otherHostDir, 'host.cmd');
  writeFileSync(otherLauncher, '@echo off\r\n"%~dp0..\\presence-hosts\\node.exe" "%~dp0native\\host.mjs" %*\r\n');
  installState(path.join(localAppData, EXTENSION_DIR_NAME));

  const result = await removeHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(sha256(node), before, 'a runtime used by another host was deleted or changed');
  assert.equal(existsSync(otherLauncher), true, 'another host was removed');
  assert.equal(existsSync(path.join(localAppData, EXTENSION_DIR_NAME)), false, 'the suite extension dir was not removed');
});

test('uninstall refuses an extension dir without an install-state marker', async (t) => {
  const localAppData = freshTemp('ps-hardening-');
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  const extensionDir = path.join(localAppData, EXTENSION_DIR_NAME);
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(path.join(extensionDir, 'keep.txt'), 'keep');

  const result = await removeHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, false);
  assert.equal(existsSync(extensionDir), true, 'a foreign extension directory was removed');
  assert.equal(existsSync(path.join(extensionDir, 'keep.txt')), true);
  const check = result.checks.find((entry) => entry.name === 'uninstall preflight');
  assert.equal(check?.ok, false);
  assert.match(check.detail, /install-state marker/);
});

test('uninstall refuses an extension dir whose marker names another package', async (t) => {
  const localAppData = freshTemp('ps-hardening-');
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  const extensionDir = path.join(localAppData, EXTENSION_DIR_NAME);
  installState(extensionDir, 'a-foreign-package', EXTENSION_DIR_NAME);

  const result = await removeHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.ok, false);
  assert.equal(existsSync(extensionDir), true, 'a foreign marker was trusted');
});

test('TOCTOU: a junction planted after validation aborts install with no outside writes', async (t) => {
  const source = pinnedFixture(t);
  if (!source) return;
  const localAppData = freshTemp('ps-toctou-root-');
  const outside = freshTemp('ps-toctou-outside-');
  let planted = false;

  const result = await installHost({
    localAppData,
    nodeSource: source,
    exec: fakeExec(manifestFor(localAppData)),
    onBeforeWrite: () => {
      if (planted) return;
      // Planted after installPaths validation, before the first payload copy.
      mkdirSync(path.join(localAppData, INSTALL_DIR_NAME), { recursive: true });
      symlinkSync(outside, path.join(localAppData, INSTALL_DIR_NAME, 'native'), 'junction');
      planted = true;
    },
  });

  assert.equal(planted, true, 'the test hook did not plant the junction');
  assert.equal(result.ok, false, 'an aborted write must not return ok: true');
  const failed = result.checks.find((check) => check.ok === false);
  assert.ok(failed, JSON.stringify(result.checks));
  assert.equal(failed.name, 'safe write');
  assert.match(failed.detail, /reparse point|realpath mismatch/);
  assert.deepEqual(readdirSync(outside), [], 'a file landed outside LOCALAPPDATA');
  assert.equal(existsSync(path.join(outside, 'host.mjs')), false);
  assert.equal(existsSync(path.join(outside, 'node.exe')), false);
});

test('uninstall validates the extension dir before any registry delete or removal', async () => {
  const localAppData = freshTemp('ps-uninstall-order-');
  const outside = freshTemp('ps-uninstall-order-outside-');
  const calls = [];
  const exec = async (args) => {
    calls.push(args.slice());
    if (args[0] === 'delete') return { stdout: '' };
    throw new Error('not found');
  };
  const hostDir = path.join(localAppData, INSTALL_DIR_NAME);
  mkdirSync(path.join(hostDir, 'native'), { recursive: true });
  writeFileSync(path.join(hostDir, 'native', 'host.mjs'), 'keep\n');
  symlinkSync(outside, path.join(localAppData, EXTENSION_DIR_NAME), 'junction');
  writeFileSync(path.join(outside, 'keep.txt'), 'foreign\n');

  const result = await removeHost({ root: REPO_ROOT, localAppData, exec });

  assert.equal(result.ok, false);
  assert.equal(calls.filter((call) => call[0] === 'delete').length, 0, 'a registry key was deleted before preflight');
  assert.equal(existsSync(path.join(hostDir, 'native', 'host.mjs')), true, 'the install dir was removed');
  assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'foreign\n', 'the junction target was touched');
  const check = result.checks.find((entry) => entry.name === 'uninstall preflight');
  assert.equal(check?.ok, false);
  assert.match(check.detail, /reparse point|extension dir/);
});
test('TOCTOU temp check: a parent swapped after the temp write is removed and reported', async (t) => {
  const source = pinnedFixture(t);
  if (!source) return;
  const localAppData = freshTemp('ps-swap-root-');
  const outside = freshTemp('ps-swap-outside-');
  const nativeDir = path.join(localAppData, INSTALL_DIR_NAME, 'native');
  mkdirSync(nativeDir, { recursive: true });
  let swapped = false;

  const result = await installHost({
    localAppData,
    nodeSource: source,
    exec: fakeExec(manifestFor(localAppData)),
    onPhase: (phase, phasePath) => {
      if (phase !== 'afterTempWrite' || swapped) return;
      if (path.dirname(phasePath).toLowerCase() !== nativeDir.toLowerCase()) return;
      copyFileSync(phasePath, path.join(outside, path.basename(phasePath)));
      rmSync(nativeDir, { recursive: true, force: true });
      symlinkSync(outside, nativeDir, 'junction');
      swapped = true;
    },
  });

  assert.deepEqual(readdirSync(outside), [], 'an outside file survived');
  assert.equal(result.ok, false, 'an escaped write reported success');
  const failed = result.checks.find((check) => check.name === 'safe write');
  assert.equal(failed?.ok, false, JSON.stringify(result.checks));
  assert.match(failed.detail, /^payload native\/host\.mjs temp file escapes LocalAppData: /, failed.detail);
  assert.equal(readdirSync(path.join(localAppData, INSTALL_DIR_NAME)).filter((name) => name.startsWith('.presence-tmp-')).length, 0);
});

test('TOCTOU final check: a parent swapped before the rename is removed and reported', async (t) => {
  const source = pinnedFixture(t);
  if (!source) return;
  const localAppData = freshTemp('ps-swap-root-');
  const outside = freshTemp('ps-swap-outside-');
  const nativeDir = path.join(localAppData, INSTALL_DIR_NAME, 'native');
  mkdirSync(nativeDir, { recursive: true });
  let swapped = false;

  const result = await installHost({
    localAppData,
    nodeSource: source,
    exec: fakeExec(manifestFor(localAppData)),
    onPhase: (phase, phasePath) => {
      if (phase !== 'beforeRename' || swapped) return;
      if (path.dirname(phasePath).toLowerCase() !== nativeDir.toLowerCase()) return;
      copyFileSync(phasePath, path.join(outside, path.basename(phasePath)));
      rmSync(nativeDir, { recursive: true, force: true });
      symlinkSync(outside, nativeDir, 'junction');
      swapped = true;
    },
  });

  assert.deepEqual(readdirSync(outside), [], 'an outside file survived');
  assert.equal(result.ok, false, 'an escaped write reported success');
  const failed = result.checks.find((check) => check.name === 'safe write');
  assert.equal(failed?.ok, false, JSON.stringify(result.checks));
  assert.match(failed.detail, /^payload native\/host\.mjs final file escapes LocalAppData: /, failed.detail);
  assert.equal(readdirSync(path.join(localAppData, INSTALL_DIR_NAME)).filter((name) => name.startsWith('.presence-tmp-')).length, 0);
});

test('LOCALAPPDATA behind a junction installs into the resolved root', async (t) => {
  const source = pinnedFixture(t);
  if (!source) return;
  const realRoot = freshTemp('ps-real-local-');
  const alias = path.join(freshTemp('ps-alias-parent-'), 'LocalAppDataLink');
  symlinkSync(realRoot, alias, 'junction');

  const result = await installHost({
    localAppData: alias,
    nodeSource: source,
    exec: fakeExec(path.join(alias, INSTALL_DIR_NAME, 'host-manifest.json')),
  });

  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(result.checks.some((check) => check.name === 'safe write' && !check.ok), false);
  assert.equal(existsSync(path.join(realRoot, INSTALL_DIR_NAME, 'host.cmd')), true);
  assert.equal(existsSync(path.join(realRoot, HOSTS_DIR_NAME, 'node.exe')), true);
});

test('every uninstall junction target returns a structured preflight refusal with zero deletes', async () => {
  for (const target of ['install dir', 'extension dir', 'node path']) {
    const localAppData = freshTemp('ps-junction-target-');
    const outside = freshTemp('ps-junction-outside-');
    const marker = path.join(outside, 'keep.txt');
    writeFileSync(marker, 'keep');
    if (target === 'install dir') {
      symlinkSync(outside, path.join(localAppData, INSTALL_DIR_NAME), 'junction');
    } else if (target === 'extension dir') {
      symlinkSync(outside, path.join(localAppData, EXTENSION_DIR_NAME), 'junction');
    } else {
      mkdirSync(path.join(localAppData, HOSTS_DIR_NAME), { recursive: true });
      symlinkSync(outside, path.join(localAppData, HOSTS_DIR_NAME, 'node.exe'), 'junction');
    }
    const calls = [];
    const exec = async (args) => {
      calls.push(args.slice());
      return { stdout: '' };
    };

    const result = await removeHost({ root: REPO_ROOT, localAppData, exec });
    assert.equal(result.ok, false, target);
    const preflight = result.checks.find((check) => check.name === 'uninstall preflight');
    assert.equal(preflight?.ok, false, `${target}: ${JSON.stringify(result.checks)}`);
    assert.equal(calls.filter((call) => call[0] === 'delete').length, 0, `${target}: a delete was recorded`);
    assert.equal(readFileSync(marker, 'utf8'), 'keep', `${target}: outside file was touched`);
  }
});

test('mid-copy failure names directories created this run and leaves foreign files alone', async (t) => {
  const source = pinnedFixture(t);
  if (!source) return;
  const localAppData = freshTemp('ps-partial-root-');
  const outside = freshTemp('ps-partial-outside-');
  const installDir = path.join(localAppData, INSTALL_DIR_NAME);
  const nativeDir = path.join(installDir, 'native');
  mkdirSync(installDir, { recursive: true });
  const foreign = path.join(installDir, 'keep.txt');
  writeFileSync(foreign, 'foreign data\n');
  let swapped = false;

  const result = await installHost({
    localAppData,
    nodeSource: source,
    exec: fakeExec(manifestFor(localAppData)),
    onPhase: (phase, phasePath) => {
      if (phase !== 'afterTempWrite' || swapped) return;
      if (path.dirname(phasePath).toLowerCase() !== nativeDir.toLowerCase()) return;
      copyFileSync(phasePath, path.join(outside, path.basename(phasePath)));
      rmSync(nativeDir, { recursive: true, force: true });
      symlinkSync(outside, nativeDir, 'junction');
      swapped = true;
    },
  });

  assert.equal(swapped, true);
  assert.equal(result.ok, false);
  const failed = result.checks.find((check) => check.name === 'safe write');
  assert.match(failed.detail, /\(created this run: /, failed.detail);
  assert.ok(failed.detail.includes(nativeDir), failed.detail);
  assert.equal(readFileSync(foreign, 'utf8'), 'foreign data\n', 'a pre-existing file was deleted');
  assert.deepEqual(readdirSync(outside), [], 'an outside file survived');
});
test('inspectHost reports the shared runtime without treating it as a trace', async (t) => {
  const localAppData = freshTemp('ps-hardening-');
  const installed = await installPinned(t, localAppData);
  if (!installed) return;
  installState(path.join(localAppData, EXTENSION_DIR_NAME));
  const before = snapshot(localAppData);

  const result = await inspectHost({ root: REPO_ROOT, localAppData, exec: fakeExec(manifestFor(localAppData)) });
  assert.equal(result.present, true);
  assert.equal(result.checks.find((check) => check.name === 'shared Node (kept)')?.present, true);
  assert.equal(result.checks.find((check) => check.name === 'shared Node (kept)')?.shared, true);
  assert.equal(result.checks.find((check) => check.name === 'extension dir')?.present, true);
  assert.equal(snapshot(localAppData), before, 'inspectHost changed installed data');
});