import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CLIENT_ID } from "../config.js";
import { REPLAY_MAX_AGE_MS, createHost, isReplayable } from "../native/host.mjs";
import { DEFAULT_HANDSHAKE_TIMEOUT_MS } from "../native/ipc.mjs";

const NOW = 1_700_000_000_000;
const NOW_SEC = Math.floor(NOW / 1000);

test("isReplayable refuses a pair whose end has passed", () => {
  assert.equal(isReplayable({ timestamps: { start: 1, end: 2 } }, NOW), false);
  assert.equal(
    isReplayable({ timestamps: { start: NOW_SEC - 10, end: NOW_SEC } }, NOW),
    false,
    "an end at now is already finished"
  );
  assert.equal(
    isReplayable({ timestamps: { start: NOW - 20_000, end: NOW - 1 } }, NOW),
    false,
    "a millisecond end in the past"
  );
});

test("isReplayable keeps a pair whose end is in the future", () => {
  assert.equal(isReplayable({ timestamps: { start: NOW_SEC, end: NOW_SEC + 60 } }, NOW), true);
  assert.equal(isReplayable({ timestamps: { start: NOW, end: NOW + 60_000 } }, NOW), true);
});

test("isReplayable keeps unknown ranges", () => {
  const unknowns = [
    null,
    {},
    { timestamps: null },
    { timestamps: "junk" },
    { timestamps: {} },
    { timestamps: { end: "nonsense" } },
    { timestamps: { end: null } },
    { timestamps: { end: "" } },
    { timestamps: { end: Infinity } },
  ];
  for (const activity of unknowns) {
    assert.equal(isReplayable(activity, NOW), true, JSON.stringify(activity));
  }
});

function fakeHost() {
  const clients = [];
  const timers = new Map();
  let nextId = 1;
  const createClient = (options) => {
    const client = {
      ready: false,
      sent: [],
      async connect() {
        this.ready = true;
        return { ok: true };
      },
      async setActivity(activity) {
        this.sent.push(activity);
        return { ok: true };
      },
      close() {
        this.ready = false;
      },
    };
    clients.push(client);
    client.options = options;
    return client;
  };
  const host = createHost({
    send() {},
    createClient,
    createIpcClient: createClient,
    setTimeoutImpl: (fn) => {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeoutImpl: (id) => timers.delete(id),
    randomImpl: () => 0.5,
  });
  return { host, clients, timers };
}

const latestYtClient = (fx) =>
  fx.clients.filter((client) => client.options?.source === "youtube-music").at(-1);

async function fireReconnect(fx) {
  const [fire] = [...fx.timers.values()];
  assert.ok(fire, "a reconnect was scheduled");
  fx.timers.clear();
  fire();
  await new Promise((resolve) => setImmediate(resolve));
}

test("reconnect does not replay an expired pair", async () => {
  const fx = fakeHost();
  await fx.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await fx.host.handle({
    t: "activity",
    source: "youtube-music",
    id: "a1",
    activity: { details: "Song", timestamps: { start: 1, end: 2 } },
  });
  assert.equal(latestYtClient(fx).sent.length, 1, "the live activity was delivered");

  await fx.host.handle({ t: "hello", clientId: "1566530911514923189", version: 1, transport: "arrpc" });
  assert.equal(latestYtClient(fx).sent.length, 0, "no expired replay after reconnect");
  fx.host.close();
});

test("reconnect refuses a remembered activity whose send stamp is older than the replay bound", async () => {
  const realNow = Date.now;
  let clock = NOW;
  Date.now = () => clock;
  try {
    for (const activity of [
      { details: "Paused" },
      { details: "Timed", timestamps: { start: NOW_SEC, end: NOW_SEC + 3600 } },
    ]) {
      const fx = fakeHost();
      await fx.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
      await fx.host.handle({ t: "activity", source: "youtube-music", id: "a3", activity });
      assert.equal(latestYtClient(fx).sent.length, 1, "the live activity was delivered");
      assert.equal(Object.keys(activity).includes("__presenceSentAt"), false, "the stamp stays off the wire");

      clock += REPLAY_MAX_AGE_MS + 1;
      await fx.host.handle({ t: "hello", clientId: "1566530911514923189", version: 1, transport: "arrpc" });
      assert.equal(latestYtClient(fx).sent.length, 0, "a stale remembered activity is not replayed");
      fx.host.close();
    }
  } finally {
    Date.now = realNow;
  }
});

test("reconnect still replays an untimed activity", async () => {
  const fx = fakeHost();
  await fx.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await fx.host.handle({
    t: "activity",
    source: "youtube-music",
    id: "a2",
    activity: { details: "Song" },
  });
  await fx.host.handle({ t: "hello", clientId: "1566530911514923189", version: 1, transport: "arrpc" });
  assert.equal(latestYtClient(fx).sent.length, 1, "an unknown range is still replayed");
  fx.host.close();
});

test("BLOCK a cleared source is not replayed after reconnect or transport-change hello", async () => {
  const fx = fakeHost();
  await fx.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await fx.host.handle({ t: "activity", source: "youtube-music", id: "b1", activity: { details: "Song" } });
  const nonNullSent = () => fx.clients.flatMap((c) => c.sent).filter((a) => a !== null);
  assert.equal(nonNullSent().length, 1, "live activity delivered once");
  await fx.host.handle({ t: "activity", source: "youtube-music", id: "b2", activity: null });
  await new Promise((r) => setImmediate(r));
  await fx.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "ipc" });
  for (let i = 0; i < 5 && fx.timers.size; i += 1) await fireReconnect(fx).catch(() => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(nonNullSent().length, 1, "transport-change hello does not replay the cleared source");
  await fx.host.handle({ t: "hello", clientId: "1566530911514923189", version: 1, transport: "ipc" });
  for (let i = 0; i < 5 && fx.timers.size; i += 1) await fireReconnect(fx).catch(() => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(nonNullSent().length, 1, "reconnect does not replay the cleared source");
  fx.host.close();
});
test("MAJOR-2 pendingClear retained on hung clear and succeeds on retry without replay", async () => {
  const timers = new Map();
  let nextId = 1;
  let nullFailures = 2;
  const clients = [];
  const createClient = () => {
    const client = {
      ready: false,
      sent: [],
      async connect() {
        this.ready = true;
        return { ok: true };
      },
      async setActivity(activity) {
        this.sent.push(activity);
        if (activity === null && nullFailures > 0) {
          nullFailures -= 1;
          return { ok: false, error: "hung" };
        }
        return { ok: true };
      },
      close() {
        this.ready = false;
      },
    };
    clients.push(client);
    return client;
  };
  const host = createHost({
    send() {},
    createClient,
    createIpcClient: createClient,
    setTimeoutImpl: (fn) => {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeoutImpl: (id) => timers.delete(id),
    randomImpl: () => 0.5,
  });
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const fire = async () => {
    const [fn] = [...timers.values()];
    assert.ok(fn, "a reconnect retry was scheduled");
    timers.clear();
    fn();
    await flush();
  };
  const nulls = () => clients.flatMap((c) => c.sent).filter((a) => a === null).length;
  const cards = () => clients.flatMap((c) => c.sent).filter((a) => a !== null).length;
  await host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await host.handle({ t: "activity", source: "youtube-music", id: "m1", activity: { details: "Song" } });
  await flush();
  assert.equal(cards(), 1, "live card delivered");
  await host.handle({ t: "activity", source: "youtube-music", id: "m2", activity: null });
  await flush();
  assert.equal(nulls(), 1, "first null attempted and hung");
  assert.equal(timers.size, 1, "hung clear is rescheduled");
  await fire();
  assert.equal(nulls(), 2, "reconnect clear attempted");
  assert.equal(timers.size, 1, "pendingClear retained and rescheduled after a failed reconnect clear");
  await fire();
  assert.equal(nulls(), 3, "null retried until the host confirms it");
  await host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "ipc" });
  for (let i = 0; i < 3 && timers.size; i += 1) await fire();
  await flush();
  assert.equal(cards(), 1, "the cleared card is not replayed after the confirmed clear");
  host.close();
});

function replayRig() {
  const timers = new Map();
  const delays = [];
  let nextId = 1;
  const clients = [];
  const state = { failNull: 0, failNonNull: 0 };
  const createClient = () => {
    const client = {
      ready: false,
      sent: [],
      async connect() {
        this.ready = true;
        return { ok: true };
      },
      async setActivity(activity) {
        this.sent.push(activity);
        if (activity === null && state.failNull > 0) {
          state.failNull -= 1;
          return { ok: false, error: "rejected" };
        }
        if (activity !== null && state.failNonNull > 0) {
          state.failNonNull -= 1;
          return { ok: false, error: "rejected" };
        }
        return { ok: true };
      },
      close() {
        this.ready = false;
      },
    };
    clients.push(client);
    return client;
  };
  const host = createHost({
    send() {},
    createClient,
    createIpcClient: createClient,
    setTimeoutImpl: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, delay: ms });
      delays.push(ms);
      return id;
    },
    clearTimeoutImpl: (id) => timers.delete(id),
    randomImpl: () => 0.5,
  });
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const fire = async () => {
    const [entry] = [...timers.values()];
    assert.ok(entry, "a reconnect retry was scheduled");
    timers.clear();
    entry.fn();
    await flush();
  };
  const sentAll = () => clients.flatMap((c) => c.sent);
  const nulls = () => sentAll().filter((a) => a === null).length;
  const cards = () => sentAll().filter((a) => a !== null);
  return { host, clients, timers, delays, state, flush, fire, sentAll, nulls, cards };
}

test("MAJOR3 newer live success clears pendingClear so reconnect does not null the live card", async () => {
  const rig = replayRig();
  await rig.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await rig.host.handle({ t: "activity", source: "youtube-music", id: "a1", activity: { details: "Song" } });
  await rig.flush();
  assert.equal(rig.cards().length, 1, "first live card delivered");

  rig.state.failNull = 1;
  await rig.host.handle({ t: "activity", source: "youtube-music", id: "a2", activity: null });
  await rig.flush();
  assert.equal(rig.nulls(), 1, "clear attempted once and failed, pendingClear retained");
  assert.equal(rig.timers.size, 1, "failed clear rescheduled a reconnect");

  await rig.host.handle({ t: "activity", source: "youtube-music", id: "a3", activity: { details: "Song2" } });
  await rig.flush();
  assert.equal(rig.cards().at(-1)?.details, "Song2", "newer live card delivered");

  await rig.fire();
  assert.equal(rig.nulls(), 1, "reconnect after the newer live success sends no null");

  await rig.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "ipc" });
  for (let i = 0; i < 3 && rig.timers.size; i += 1) await rig.fire();
  await rig.flush();
  assert.equal(rig.nulls(), 1, "transport-change reconnect replay sends no null");
  assert.equal(rig.cards().at(-1)?.details, "Song2", "live card survives reconnect");
  rig.host.close();
});

test("MAJOR3 replay failure reschedules with backoff and then succeeds", async () => {
  const rig = replayRig();
  await rig.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await rig.host.handle({ t: "activity", source: "youtube-music", id: "b1", activity: { details: "Song" } });
  await rig.flush();
  assert.equal(rig.cards().length, 1, "live card delivered");

  rig.state.failNonNull = 1;
  await rig.host.handle({ t: "hello", clientId: "1566530911514923189", version: 1, transport: "arrpc" });
  assert.equal(rig.cards().length, 2, "hello change attempts the replay at once and it fails");
  assert.equal(rig.timers.size, 1, "generic replay failure is rescheduled, not dropped");
  await rig.fire();
  assert.equal(rig.cards().length, 3, "replay retried and succeeded");
  assert.equal(rig.cards().at(-1)?.details, "Song");
  assert.equal(rig.timers.size, 0, "no retry left after replay success");
  rig.host.close();
});

test("minor1 repeated clear failures grow reconnect backoff to the cap", async () => {
  const rig = replayRig();
  await rig.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await rig.host.handle({ t: "activity", source: "youtube-music", id: "c1", activity: { details: "Song" } });
  await rig.flush();

  rig.state.failNull = 99;
  await rig.host.handle({ t: "activity", source: "youtube-music", id: "c2", activity: null });
  await rig.flush();
  assert.deepEqual(rig.delays, [1000], "first clear failure schedules at the base delay");
  await rig.fire();
  await rig.fire();
  await rig.fire();
  await rig.fire();
  assert.deepEqual(
    rig.delays.slice(0, 5),
    [1000, 2000, 4000, 5000, 5000],
    "clear failures grow the backoff to its cap instead of looping at the base delay"
  );

  rig.state.failNull = 0;
  await rig.fire();
  assert.equal(rig.timers.size, 0, "confirmed clear ends the retry episode");

  await rig.host.handle({ t: "activity", source: "youtube-music", id: "c3", activity: { details: "Song3" } });
  await rig.flush();
  rig.state.failNull = 1;
  await rig.host.handle({ t: "activity", source: "youtube-music", id: "c4", activity: null });
  await rig.flush();
  assert.equal(rig.delays.at(-1), 1000, "delay resets to base after a confirmed success");
  rig.host.close();
});
function genRig() {
  const timers = new Map();
  let nextId = 1;
  const clients = [];
  const pending = [];
  const createClient = () => {
    const client = {
      ready: false,
      sent: [],
      async connect() {
        this.ready = true;
        return { ok: true };
      },
      setActivity(activity) {
        this.sent.push(activity);
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        pending.push({ activity, resolve });
        return promise;
      },
      close() {
        this.ready = false;
      },
    };
    clients.push(client);
    return client;
  };
  const host = createHost({
    send() {},
    createClient,
    createIpcClient: createClient,
    setTimeoutImpl: (fn) => {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeoutImpl: (id) => timers.delete(id),
    randomImpl: () => 0.5,
  });
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const resolveNext = (result) => {
    const call = pending.shift();
    assert.ok(call, "a setActivity call is in flight");
    call.resolve(result);
  };
  const fire = async () => {
    const [fn] = [...timers.values()];
    assert.ok(fn, "a reconnect retry was scheduled");
    timers.clear();
    fn();
    await flush();
  };
  const nulls = () => clients.flatMap((c) => c.sent).filter((a) => a === null).length;
  return { host, clients, timers, pending, flush, resolveNext, fire, nulls };
}

test("GEN-1 stale clear success retains newer pendingClear and retries on failure", async () => {
  const rig = genRig();
  await rig.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  const live = rig.host.handle({ t: "activity", source: "youtube-music", id: "g1-live", activity: { details: "Song" } });
  await rig.flush();
  rig.resolveNext({ ok: true });
  await live;
  await rig.flush();

  const clear1 = rig.host.handle({ t: "activity", source: "youtube-music", id: "g1-clear1", activity: null });
  await rig.flush();
  assert.equal(rig.pending.length, 1, "clear gen1 in flight");
  const clear2 = rig.host.handle({ t: "activity", source: "youtube-music", id: "g1-clear2", activity: null });
  await rig.flush();

  rig.resolveNext({ ok: true });
  await clear1;
  await rig.flush();
  assert.equal(rig.pending.length, 1, "clear gen2 attempted after stale gen1 success");
  assert.equal(rig.pending[0].activity, null, "gen2 attempt is a clear");

  rig.resolveNext({ ok: false, error: "rejected" });
  await clear2;
  await rig.flush();
  assert.equal(rig.timers.size, 1, "gen2 transient failure schedules a retry, not refused");

  await rig.fire();
  assert.equal(rig.pending.length, 1, "gen2 retry clear in flight");
  rig.resolveNext({ ok: true });
  await rig.flush();
  assert.equal(rig.timers.size, 0, "gen2 confirmed clear ends the retry");
  assert.equal(rig.nulls(), 3, "gen1, gen2 and gen2 retry clears attempted");
  rig.host.close();
});

test("GEN-2 reconnect stale clear success retains newer pendingClear and retries on failure", async () => {
  const rig = genRig();
  await rig.host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  const live = rig.host.handle({ t: "activity", source: "youtube-music", id: "g2-live", activity: { details: "Song" } });
  await rig.flush();
  rig.resolveNext({ ok: true });
  await live;
  await rig.flush();

  const clear1 = rig.host.handle({ t: "activity", source: "youtube-music", id: "g2-clear1", activity: null });
  await rig.flush();
  rig.resolveNext({ ok: false, error: "rejected" });
  await clear1;
  await rig.flush();
  assert.equal(rig.timers.size, 1, "failed gen1 clear rescheduled");

  await rig.fire();
  assert.equal(rig.pending.length, 1, "reconnect clear gen1 in flight");
  const clear2 = rig.host.handle({ t: "activity", source: "youtube-music", id: "g2-clear2", activity: null });
  await rig.flush();

  rig.resolveNext({ ok: true });
  await rig.flush();
  assert.equal(rig.pending.length, 1, "clear gen2 attempted after stale reconnect success");
  assert.equal(rig.pending[0].activity, null, "gen2 attempt is a clear");

  rig.resolveNext({ ok: false, error: "rejected" });
  await clear2;
  await rig.flush();
  assert.equal(rig.timers.size, 1, "gen2 transient failure schedules a retry, not refused");

  await rig.fire();
  assert.equal(rig.pending.length, 1, "gen2 retry clear in flight");
  rig.resolveNext({ ok: true });
  await rig.flush();
  assert.equal(rig.timers.size, 0, "gen2 confirmed clear ends the retry");
  assert.equal(rig.nulls(), 4, "gen1 delivery, reconnect gen1, gen2 and gen2 retry clears attempted");
  rig.host.close();
});

test("host falls through from arRPC to IPC when arRPC is unavailable", async () => {
  assert.equal(DEFAULT_HANDSHAKE_TIMEOUT_MS, 15000, "handshake window beats slow Discord IPC latency");
  const frames = [];
  const ipcClients = [];
  const makeIpc = (options) => {
    const client = {
      options,
      ready: false,
      sent: [],
      async connect() { this.ready = true; return { ok: true }; },
      async setActivity(activity) { this.sent.push(activity); return { ok: true }; },
      close() { this.ready = false; },
    };
    ipcClients.push(client);
    return client;
  };
  const makeArrpc = (options) => ({
    options,
    ready: false,
    async connect() { return { ok: false, error: "arrpc-unavailable", detail: "absent" }; },
    async setActivity() { return { ok: false, error: "arrpc-unavailable" }; },
    close() {},
  });
  const host = createHost({ send: (m) => frames.push(m), createClient: makeArrpc, createIpcClient: makeIpc });
  await host.handle({ t: "hello", clientId: DEFAULT_CLIENT_ID, version: 1, transport: "arrpc" });
  await host.handle({ t: "activity", source: "youtube-music", id: "fb-1", activity: { details: "Song" } });
  const ackFrame = frames.find((m) => m.t === "ack" && m.id === "fb-1");
  assert.equal(ackFrame?.ok, true, "activity acks over the IPC fallthrough");
  assert.ok(ipcClients.some((c) => c.options.source === "youtube-music" && c.sent.some((a) => a?.details === "Song")), "IPC client received the activity");
  host.close();
});
