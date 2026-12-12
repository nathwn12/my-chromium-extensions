import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { createHost as createPsHost, RECONNECT as PS_RECONNECT, isReplayable as psReplayable } from '../native/host.mjs';
import { createDecoder } from '../native/native-framing.mjs';
import { regError as psRegError, REG_TIMEOUT_MS as PS_TIMEOUT } from '../scripts/install-host.mjs';
import { Host as CrHost, RECONNECT as CR_RECONNECT } from '../../crunchy-presence/native/host.mjs';
import { isReplayable as crReplayable } from '../../crunchy-presence/native/ipc.mjs';
import { regError as crRegError, REG_TIMEOUT_MS as CR_TIMEOUT } from '../../crunchy-presence/scripts/install-host.mjs';
import { createHost as createYtHost, RECONNECT as YT_RECONNECT, isReplayable as ytReplayable } from '../../youtube-music-presence/native/host.mjs';
import { regError as ytRegError, REG_TIMEOUT_MS as YT_TIMEOUT } from '../../youtube-music-presence/scripts/install-host.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_ID = '1566530911514923188';
const OTHER_ID = '1234567890123456789';
const NOW = 1_700_000_000_000;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeClient() {
  return {
    ready: false,
    closed: false,
    sent: [],
    async connect() { this.ready = true; return { ok: true }; },
    async setActivity(activity) {
      if (!this.ready) return { ok: false, error: 'not connected' };
      this.sent.push(activity);
      return { ok: true, appName: 'Discord' };
    },
    close() { this.ready = false; this.closed = true; },
  };
}

function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    set(fn) { const id = next++; pending.set(id, fn); return id; },
    clear(id) { pending.delete(id); },
    fireAll() { const fns = [...pending.values()]; pending.clear(); for (const fn of fns) fn(); },
  };
}

function hostFrames() {
  const frames = [];
  const clients = [];
  const timers = manualTimers();
  const host = createPsHost({
    send: (m) => frames.push(m),
    createClient: (options) => { const c = fakeClient(); c.options = options; clients.push(c); return c; },
    createIpcClient: (options) => { const c = fakeClient(); c.options = options; clients.push(c); return c; },
    setTimeoutImpl: timers.set,
    clearTimeoutImpl: timers.clear,
    randomImpl: () => 0.5,
  });
  return { host, frames, clients, timers };
}

function downHost(create) {
  const timers = manualTimers();
  const client = fakeClient();
  let down = true;
  client.connect = async function () {
    if (down) return { ok: false, error: 'discord-closed', detail: 'absent' };
    this.ready = true;
    return { ok: true };
  };
  const host = create({
    send() {},
    createClient: () => client,
    createIpcClient: () => client,
    setTimeoutImpl: timers.set,
    clearTimeoutImpl: timers.clear,
    randomImpl: () => 0.5,
  });
  return { host, client, clients: [client], timers, go() { down = false; } };
}

function capture() {
  const chunks = [];
  return {
    out: { write(chunk) { chunks.push(Buffer.from(chunk)); } },
    decode() { const decoder = createDecoder(); return chunks.flatMap((chunk) => decoder.push(chunk)); },
  };
}

test('P0 all three hosts share the 1 s / 5 s / 30% reconnect policy', () => {
  for (const [pkg, policy] of [
    ['presence-suite', PS_RECONNECT],
    ['crunchy-presence', CR_RECONNECT],
    ['youtube-music-presence', YT_RECONNECT],
  ]) {
    assert.deepEqual({ ...policy }, { baseMs: 1000, maxMs: 5000, jitter: 0.3 }, pkg);
  }
});

test('P1 isReplayable agrees on the same fixtures in all three hosts', () => {
  const fixtures = [
    [null, true],
    [{}, true],
    [{ timestamps: null }, true],
    [{ timestamps: 'junk' }, true],
    [{ timestamps: {} }, true],
    [{ timestamps: { end: 'not a time' } }, true],
    [{ timestamps: { end: Number.NaN } }, true],
    [{ timestamps: { end: Number.POSITIVE_INFINITY } }, true],
    [{ timestamps: { end: '' } }, true],
    [{ timestamps: { start: NOW - 1000, end: NOW + 60_000 } }, true],
    [{ timestamps: { start: NOW - 60_000, end: NOW - 1000 } }, false],
    [{ timestamps: { end: Math.floor(NOW / 1000) + 60 } }, true],
    [{ timestamps: { end: Math.floor(NOW / 1000) - 60 } }, false],
  ];
  for (const [activity, expected] of fixtures) {
    const actual = [psReplayable(activity, NOW), crReplayable(activity, NOW), ytReplayable(activity, NOW)];
    assert.equal(new Set(actual).size, 1, JSON.stringify(activity));
    assert.equal(actual[0], expected, JSON.stringify(activity));
  }
});

test('P2 every reg.exe exec has a 10 s timeout and a named timeout error', () => {
  const impls = [
    ['presence-suite', PS_TIMEOUT, psRegError],
    ['crunchy-presence', CR_TIMEOUT, crRegError],
    ['youtube-music-presence', YT_TIMEOUT, ytRegError],
  ];
  for (const [pkg, timeout, regError] of impls) {
    assert.equal(timeout, 10_000, pkg);
    const file = path.join(REPO, 'packages', pkg, 'scripts', 'install-host.mjs');
    assert.match(readFileSync(file, 'utf8'), /timeout: REG_TIMEOUT_MS/, pkg);
    const error = Object.assign(new Error('spawn reg ETIMEDOUT'), { killed: true, signal: 'SIGTERM' });
    const named = regError(['add', 'key'], error);
    assert.equal(named.name, 'RegTimeoutError', pkg);
    assert.equal(named.code, 'REG_TIMEOUT', pkg);
    assert.match(named.message, /timed out after 10000 ms/, pkg);
  }
});

test('C1 presence-suite uses valid per-source ids and ignores malformed ones', async () => {
  const { host, clients, frames } = hostFrames();
  await host.handle({ t: 'hello', clientId: DEFAULT_ID, version: 1, transport: 'ipc',
    clientIds: { crunchy: OTHER_ID, 'youtube-music': 'bad' } });
  await host.handle({ t: 'activity', source: 'crunchy', id: 'a1', activity: { details: 'x' } });
  assert.equal(clients.filter((c) => c.options.source === 'crunchy').at(-1).options.clientId, OTHER_ID, 'valid crunchy id wins');
  assert.equal(frames.some((m) => m.state === 'error'), false, 'malformed id is not fatal');
  await host.handle({ t: 'activity', source: 'youtube-music', id: 'a2', activity: { details: 'y' } });
  assert.equal(clients.filter((c) => c.options.source === 'youtube-music').at(-1).options.clientId, DEFAULT_ID, 'malformed id falls back to default');
  host.close();
});

test('C1 youtube-music-presence uses valid per-source ids and ignores malformed ones', async () => {
  const fx = hostFrames();
  await fx.host.handle({ t: 'hello', clientId: DEFAULT_ID, version: 1, transport: 'ipc',
    clientIds: { 'youtube-music': OTHER_ID } });
  await fx.host.handle({ t: 'activity', source: 'youtube-music', id: 'a1', activity: { details: 'x' } });
  assert.equal(fx.clients.filter((c) => c.options.source === 'youtube-music').at(-1).options.clientId, OTHER_ID);
  assert.equal(fx.frames.some((m) => m.state === 'error'), false);
  fx.host.close();
});

test('C1 crunchy-presence accepts a valid per-source id with no host-level id', async () => {
  const out = capture();
  const created = [];
  const client = fakeClient();
  client.clientId = OTHER_ID;
  const host = new CrHost({ stdout: out.out, stderr: { write() {} }, onExit() {},
    makeClient: (id) => { created.push(id); client.clientId = id; return client; } });
  await host.handle({ t: 'hello', clientIds: { crunchy: OTHER_ID } });
  assert.equal(created.at(-1), OTHER_ID, 'hello with only clientIds is accepted');
  assert.equal(out.decode().some((m) => m.state === 'error'), false);

  const out2 = capture();
  const created2 = [];
  const host2 = new CrHost({ stdout: out2.out, stderr: { write() {} }, onExit() {},
    makeClient: (id) => { created2.push(id); const c = fakeClient(); c.clientId = id; return c; } });
  await host2.handle({ t: 'hello', clientId: DEFAULT_ID, clientIds: { crunchy: 'bad' } });
  assert.equal(created2.at(-1), DEFAULT_ID, 'malformed value falls back to host default');
  assert.equal(out2.decode().some((m) => m.state === 'error'), false, 'malformed value is not fatal');
});

test('C2 a clear sent while Discord is down replays before any activity', async () => {
  for (const [pkg, create] of [['presence-suite', createPsHost], ['youtube-music-presence', createYtHost]]) {
    const fx = downHost(create);
    const source = pkg === 'presence-suite' ? 'crunchy' : 'youtube-music';
    await fx.host.handle({ t: 'hello', clientId: DEFAULT_ID, version: 1, transport: 'ipc' });
    await fx.host.handle({ t: 'activity', source, id: 'clear', activity: null });
    await fx.host.handle({ t: 'activity', source, id: 'live', activity: { details: 'live' } });
    assert.equal(fx.timers.pending.size, 1, pkg + ': a retry is pending');
    fx.go();
    fx.timers.fireAll();
    await tick(); await tick();
    const sent = fx.clients.at(-1).sent;
    assert.deepEqual(sent, [null, { details: 'live' }], pkg + ': clear precedes activity');
    fx.host.close();
  }
});

test('C2 crunchy-presence replays a pending clear before the next activity', async () => {
  const out = capture();
  const client = fakeClient();
  client.clientId = DEFAULT_ID;
  let failOnce = true;
  client.connect = async function () {
    if (failOnce) { failOnce = false; throw new Error('discord ipc is not listening'); }
    this.ready = true;
    return { ok: true };
  };
  const host = new CrHost({ stdout: out.out, stderr: { write() {} }, onExit() {},
    randomImpl: () => 0.5, makeClient: () => client });
  host.retryDelay = 40;
  await host.handle({ t: 'hello', clientId: DEFAULT_ID });
  await host.handle({ t: 'activity', id: 'clear', activity: null });
  await host.handle({ t: 'activity', id: 'live', activity: { type: 3, details: 'live' } });
  const started = Date.now();
  while (client.sent.length < 2 && Date.now() - started < 1000) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(client.sent, [null, { type: 3, details: 'live' }], 'clear precedes activity');
  host.shutdown(0);
});

test('C4 the native layer forwards timestamps verbatim: the unit is decided in the builder', async () => {
  const seconds = { start: Math.floor(NOW / 1000), end: Math.floor(NOW / 1000) + 200 };
  const fx = hostFrames();
  await fx.host.handle({ t: 'hello', clientId: DEFAULT_ID, version: 1, transport: 'ipc' });
  await fx.host.handle({ t: 'activity', source: 'crunchy', id: 'sec',
    activity: { type: 3, details: 'x', timestamps: seconds } });
  assert.deepEqual(fx.clients.at(-1).sent[0].timestamps, seconds, 'seconds survive unchanged');
  fx.host.close();

  const ms = { start: NOW - 1000, end: NOW + 60_000 };
  const out = capture();
  const client = fakeClient();
  const cr = new CrHost({ stdout: out.out, stderr: { write() {} }, onExit() {}, makeClient: () => client });
  await cr.handle({ t: 'hello', clientId: DEFAULT_ID });
  await cr.handle({ t: 'activity', id: 'ms', activity: { type: 3, details: 'track', timestamps: ms } });
  assert.deepEqual(client.sent[0].timestamps, ms, 'legacy milliseconds survive unchanged');
  await cr.handle({ t: 'activity', id: 'sec', activity: { type: 3, details: 'track', timestamps: seconds } });
  assert.deepEqual(client.sent[1].timestamps, seconds, 'seconds pass validation unchanged');
});
