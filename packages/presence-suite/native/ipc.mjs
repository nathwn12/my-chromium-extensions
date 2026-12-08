/**
 * One Discord desktop IPC connection for one source.
 *
 * Discord listens on `\\.\pipe\discord-ipc-0` through `-9` and frames a
 * payload as `uint32LE opcode | uint32LE length | UTF-8 JSON`. The client
 * probes the pipes in order, sends `{v:1, client_id}` as opcode 0, accepts the
 * first READY dispatch, and matches SET_ACTIVITY replies by nonce.
 *
 * One client per source means one pipe and one socket per source, so Discord
 * desktop stacks both activities exactly as the web client does.
 *
 * Every failure is returned, never thrown: the host must keep the native loop
 * alive. This client does not reconnect on its own; the host owns backoff and
 * resends the last activity for both transports through one code path.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import net from "node:net";

export const OP = Object.freeze({ HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 });

export const DISCORD_PIPES = Object.freeze(
  Array.from({ length: 10 }, (_, index) => `\\\\.\\pipe\\discord-ipc-${index}`),
);

export const MAX_DISCORD_FRAME = 8 * 1024 * 1024;
export const DEFAULT_CONNECT_TIMEOUT_MS = 2000;
export const DEFAULT_REPLY_TIMEOUT_MS = 5000;

const localAppData = typeof process.env.LOCALAPPDATA === "string" && process.env.LOCALAPPDATA
  ? process.env.LOCALAPPDATA
  : path.join(process.env.USERPROFILE || "", "AppData", "Local");
export const TIMING_DIR = path.join(localAppData, "presence_suite", "debug");
export const TIMING_LOG = path.join(TIMING_DIR, "timing.jsonl");
export const TIMING_LIMIT_BYTES = 2 * 1024 * 1024;

const defaultFs = { existsSync, mkdirSync, statSync, appendFileSync, readFileSync };

/** One opt-in timing log. No writes unless setEnabled(true) was called. */
export function createTimingLog({
  logPath = TIMING_LOG,
  limitBytes = TIMING_LIMIT_BYTES,
  now = () => Date.now(),
  fs = defaultFs,
} = {}) {
  let enabled = false;
  let origin = 0;
  const sends = new Map();
  const directory = path.dirname(logPath);

  function write(entry) {
    if (!enabled) return;
    const line = JSON.stringify(entry) + "\n";
    try {
      if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
      if (fs.existsSync(logPath) && fs.statSync(logPath).size + Buffer.byteLength(line, "utf8") > limitBytes) return;
      fs.appendFileSync(logPath, line, "utf8");
    } catch {
    }
  }

  function setEnabled(next) {
    enabled = next === true;
    if (!enabled) { origin = 0; sends.clear(); }
  }

  function receive(sentAt, nonce = null) {
    if (!enabled) return;
    const at = now();
    origin = at;
    const entry = { ts: at, hop: "host.receive", cmd: "SET_ACTIVITY", nonce };
    const stamp = typeof sentAt === "number" ? sentAt : Number(sentAt);
    if (sentAt !== null && sentAt !== undefined && Number.isFinite(stamp)) {
      entry.transportMs = Math.max(0, at - stamp);
    }
    write(entry);
  }

  function send(nonce) {
    if (!enabled) return;
    const at = now();
    sends.set(nonce, at);
    write({ ts: at, hop: "ipc.send", cmd: "SET_ACTIVITY", nonce });
  }

  function ack(nonce) {
    if (!enabled) return;
    const at = now();
    const start = sends.get(nonce) ?? origin;
    sends.delete(nonce);
    write({ ts: at, hop: "ipc.ack", cmd: "SET_ACTIVITY", nonce, ackMs: Math.max(0, at - start) });
  }

  function timeout(nonce) {
    if (!enabled) return;
    write({ ts: now(), hop: "ipc.timeout", cmd: "SET_ACTIVITY", nonce });
  }

  function error(nonce) {
    if (!enabled) return;
    write({ ts: now(), hop: "ipc.error", cmd: "SET_ACTIVITY", nonce });
  }

  function read(limit = 200) {
    let text;
    try {
      if (!fs.existsSync(logPath)) return [];
      text = fs.readFileSync(logPath, "utf8");
    } catch {
      return [];
    }
    const cap = Number.isInteger(limit) && limit > 0 ? limit : 200;
    const lines = [];
    for (const line of String(text).split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry === "object") lines.push(entry);
      } catch {
      }
    }
    return lines.slice(-cap);
  }

  return {
    setEnabled,
    receive,
    send,
    ack,
    timeout,
    error,
    read,
    get enabled() { return enabled; },
    get logPath() { return logPath; },
  };
}

export const noTiming = Object.freeze({
  setEnabled() {},
  receive() {},
  send() {},
  ack() {},
  timeout() {},
  error() {},
  read: () => [],
});

const defaultTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/** Encode one `opcode | length | json` frame. */
export function encodeDiscordFrame(op, payload) {
  if (!Number.isInteger(op) || op < 0 || op > 4) {
    throw new TypeError("opcode must be an integer 0-4");
  }
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.length > MAX_DISCORD_FRAME) {
    throw new RangeError(`discord frame of ${json.length} bytes exceeds ${MAX_DISCORD_FRAME}`);
  }
  const frame = Buffer.allocUnsafe(8 + json.length);
  frame.writeUInt32LE(op, 0);
  frame.writeUInt32LE(json.length, 4);
  json.copy(frame, 8);
  return frame;
}

/** Decoder for `opcode + length + json` frames read off the pipe. */
export class DiscordFrameDecoder {
  #buffer = Buffer.alloc(0);

  /** @param {Uint8Array} chunk @returns {{op: number, payload: unknown}[]} */
  push(chunk) {
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError("chunk must be a Uint8Array");
    }
    this.#buffer = this.#buffer.length === 0
      ? Buffer.from(chunk)
      : Buffer.concat([this.#buffer, chunk]);

    const frames = [];
    for (;;) {
      if (this.#buffer.length < 8) break;
      const op = this.#buffer.readUInt32LE(0);
      const length = this.#buffer.readUInt32LE(4);
      if (length > MAX_DISCORD_FRAME) {
        this.#buffer = Buffer.alloc(0);
        throw new RangeError(`discord frame of ${length} bytes exceeds ${MAX_DISCORD_FRAME}`);
      }
      if (this.#buffer.length < 8 + length) break;
      const body = this.#buffer.subarray(8, 8 + length);
      this.#buffer = this.#buffer.subarray(8 + length);
      let payload;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        continue;
      }
      frames.push({ op, payload });
    }
    return frames;
  }

  get pendingBytes() {
    return this.#buffer.length;
  }
}

/** A close that Discord sent on purpose: retrying the same id will fail again. */
function fatalError(message) {
  const error = new Error(message);
  error.fatal = true;
  return error;
}

function taggedError(kind, message) {
  const error = new Error(message);
  error.kind = kind;
  return error;
}

export class DiscordIpcClient {
  #clientId;
  #source;
  #logger;
  #pipes;
  #connectImpl;
  #pid;
  #rateLimit;
  #rateWindowMs;
  #connectTimeoutMs;
  #replyTimeoutMs;
  #timers;
  #onClose;
  #timing;

  #socket = null;
  #decoder = null;
  #ready = false;
  #closed = false;
  #pipePath = null;
  #appName = null;
  #user = null;
  #pending = new Map();
  #sentAt = [];
  #queued;
  #flushTimer = null;
  #seq = 0;
  #connecting = null;
  #readyWaiter = null;

  constructor({
    clientId,
    source,
    logger = null,
    pipes = DISCORD_PIPES,
    connectImpl = (pipePath) => net.connect(pipePath),
    pid = process.pid,
    rateLimit = 40,
    rateWindowMs = 20_000,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    replyTimeoutMs = DEFAULT_REPLY_TIMEOUT_MS,
    timers = defaultTimers,
    onClose = null,
    timing = noTiming,
  } = {}) {
    if (typeof clientId !== "string" || clientId.length === 0) {
      throw new TypeError("clientId is required");
    }
    if (typeof source !== "string" || source.length === 0) {
      throw new TypeError("source is required");
    }
    if (!Array.isArray(pipes) || pipes.length === 0
      || pipes.some((pipePath) => typeof pipePath !== "string" || pipePath.length === 0)) {
      throw new TypeError("pipes must be a non-empty array of paths");
    }
    this.#clientId = clientId;
    this.#source = source;
    this.#logger = logger;
    this.#pipes = pipes;
    this.#connectImpl = connectImpl;
    this.#pid = pid;
    this.#rateLimit = rateLimit;
    this.#rateWindowMs = rateWindowMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#timers = timers;
    this.#onClose = typeof onClose === "function" ? onClose : null;
    this.#timing = timing ?? noTiming;
  }

  get ready() {
    return this.#ready;
  }

  get pipePath() {
    return this.#pipePath;
  }

  get appName() {
    return this.#appName;
  }

  get user() {
    return this.#user;
  }

  /**
   * Probe each pipe until a READY answers.
   * @returns {Promise<{ok: true, pipePath: string, user: string|null}
   *   | {ok: false, error: string, detail: string, fatal?: true}>}
   */
  connect() {
    if (this.#closed) {
      return Promise.resolve({ ok: false, error: "discord-closed", detail: "client is closed" });
    }
    if (this.#ready) {
      return Promise.resolve({ ok: true, pipePath: this.#pipePath, user: this.#user });
    }
    if (this.#connecting) return this.#connecting;
    this.#connecting = this.#connectLoop().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  /**
   * Send one SET_ACTIVITY and wait for the reply with the same nonce.
   * @param {object|null} activity
   * @returns {Promise<{ok: true, appName: string|null, queued?: true}
   *   | {ok: false, error: string}>}
   */
  async setActivity(activity) {
    if (activity !== null && (typeof activity !== "object" || Array.isArray(activity))) {
      return { ok: false, error: "invalid-activity" };
    }
    if (this.#closed || !this.#ready || !this.#socket || this.#socket.destroyed) {
      return { ok: false, error: "discord-closed" };
    }
    if (activity === null) return this.#send(null);

    this.#prune();
    if (this.#sentAt.length >= this.#rateLimit) {
      this.#queued = activity;
      this.#scheduleFlush();
      return { ok: true, appName: this.#appName, queued: true };
    }
    return this.#send(activity);
  }

  /** Close the pipe without reporting it as an unexpected disconnect. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearFlush();
    this.#queued = undefined;
    this.#readyWaiter?.reject(taggedError("discord-closed", "discord ipc client closed"));
    this.#failPending("discord-closed", "discord ipc client closed");
    this.#teardown();
  }


  async #connectLoop() {
    let primary = null;

    for (const pipePath of this.#pipes) {
      if (this.#closed) break;

      let socket;
      try {
        socket = await this.#openPipe(pipePath);
      } catch (error) {
        primary ??= error;
        this.#logger?.warn?.(`[discord-ipc:${this.#source}] probe failed on ${pipePath}: ${error?.message ?? error}`);
        continue;
      }

      this.#bind(socket, pipePath);
      let ready;
      try {
        ready = await this.#handshake();
      } catch (error) {
        this.#teardown();
        if (error?.fatal) {
          return { ok: false, error: "discord-rejected", detail: error.message, fatal: true };
        }
        primary ??= error;
        this.#logger?.warn?.(`[discord-ipc:${this.#source}] handshake failed on ${pipePath}: ${error?.message ?? error}`);
        continue;
      }

      if (this.#closed) {
        this.#teardown();
        return { ok: false, error: "discord-closed", detail: "client is closed" };
      }

      this.#ready = true;
      this.#pipePath = pipePath;
      const user = ready?.data?.user;
      this.#user = typeof user?.username === "string" && user.username.length > 0
        ? user.username
        : typeof user?.id === "string" && user.id.length > 0
          ? user.id
          : null;
      this.#logger?.info?.(`[discord-ipc:${this.#source}] connected on ${pipePath}`);
      return { ok: true, pipePath, user: this.#user };
    }

    return {
      ok: false,
      error: "discord-unavailable",
      detail: primary?.message ?? `no Discord IPC pipe answered on ${this.#pipes.length} path(s)`,
    };
  }

  #openPipe(pipePath) {
    return new Promise((resolve, reject) => {
      let socket;
      try {
        socket = this.#connectImpl(pipePath);
      } catch (error) {
        reject(error);
        return;
      }
      if (!socket || typeof socket.once !== "function") {
        reject(new Error(`connectImpl did not return a socket for ${pipePath}`));
        return;
      }

      let settled = false;
      const timer = this.#timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy?.();
        reject(new Error(`connect timeout on ${pipePath}`));
      }, this.#connectTimeoutMs);
      timer?.unref?.();

      const onConnect = () => {
        if (settled) return;
        settled = true;
        this.#timers.clearTimeout(timer);
        socket.removeListener?.("error", onError);
        resolve(socket);
      };
      const onError = (error) => {
        if (settled) return;
        settled = true;
        this.#timers.clearTimeout(timer);
        reject(error);
      };

      socket.once("connect", onConnect);
      socket.once("error", onError);
    });
  }

  #bind(socket, pipePath) {
    this.#socket = socket;
    this.#pipePath = pipePath;
    this.#decoder = new DiscordFrameDecoder();

    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("error", (error) => {
      this.#logger?.error?.(`[discord-ipc:${this.#source}] ${error?.message ?? error}`);
      this.#readyWaiter?.reject(error);
      try {
        socket.destroy();
      } catch {
      }
    });
    socket.on("close", () => this.#handleClose(socket));
    socket.on("end", () => {
      try {
        socket.destroy();
      } catch {
      }
    });
  }

  #teardown() {
    const socket = this.#socket;
    this.#socket = null;
    this.#ready = false;
    this.#decoder = null;
    this.#clearFlush();
    if (socket) {
      try {
        socket.destroy();
      } catch {
      }
    }
  }

  #handleClose(socket) {
    if (this.#socket !== socket) return;
    const wasReady = this.#ready;
    this.#socket = null;
    this.#ready = false;
    this.#decoder = null;
    this.#clearFlush();
    this.#failPending("discord-closed", "discord ipc connection closed");
    if (this.#closed || !wasReady) return;
    this.#onClose?.({ reason: "discord-closed" });
  }

  #handshake() {
    return new Promise((resolve, reject) => {
      const timer = this.#timers.setTimeout(() => {
        if (!this.#readyWaiter) return;
        this.#readyWaiter = null;
        reject(new Error("discord ipc handshake timed out"));
      }, this.#replyTimeoutMs);
      timer?.unref?.();

      this.#readyWaiter = {
        resolve: (ready) => {
          this.#timers.clearTimeout(timer);
          this.#readyWaiter = null;
          resolve(ready);
        },
        reject: (error) => {
          this.#timers.clearTimeout(timer);
          this.#readyWaiter = null;
          reject(error);
        },
      };

      try {
        this.#write(OP.HANDSHAKE, { v: 1, client_id: this.#clientId });
      } catch (error) {
        this.#readyWaiter?.reject(error);
      }
    });
  }


  #write(op, payload) {
    const socket = this.#socket;
    if (!socket || socket.destroyed) {
      throw taggedError("discord-closed", "discord ipc not connected");
    }
    socket.write(encodeDiscordFrame(op, payload));
  }

  #request(payload) {
    const nonce = `${this.#timers.now().toString(36)}-${++this.#seq}`;
    const frame = { ...payload, nonce };

    return new Promise((resolve, reject) => {
      const timer = this.#timers.setTimeout(() => {
        if (!this.#pending.delete(nonce)) return;
        this.#timing.timeout(nonce);
        reject(taggedError("hung", "discord ipc reply timed out"));
      }, this.#replyTimeoutMs);
      timer?.unref?.();

      this.#timing.send(nonce);
      this.#pending.set(nonce, {
        resolve: (value) => {
          this.#timers.clearTimeout(timer);
          this.#pending.delete(nonce);
          resolve(value);
        },
        reject: (error) => {
          this.#timers.clearTimeout(timer);
          this.#pending.delete(nonce);
          reject(error);
        },
      });

      try {
        this.#write(OP.FRAME, frame);
      } catch (error) {
        this.#timing.error(nonce);
        this.#pending.get(nonce)?.reject(error);
      }
    });
  }

  #failPending(kind, message) {
    const entries = [...this.#pending.entries()];
    this.#pending.clear();
    for (const [nonce, entry] of entries) {
      this.#timing.error(nonce);
      entry.reject(taggedError(kind, message));
    }
  }

  #onData(chunk) {
    if (!this.#decoder) return;
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      this.#logger?.error?.(`[discord-ipc:${this.#source}] framing error: ${error?.message ?? error}`);
      try {
        this.#socket?.destroy();
      } catch {
      }
      return;
    }
    for (const frame of frames) this.#onFrame(frame);
  }

  #onFrame({ op, payload }) {
    if (op === OP.PONG) return;
    if (op === OP.PING) {
      try {
        this.#write(OP.PONG, {});
      } catch {
      }
      return;
    }
    if (op === OP.CLOSE) {
      const detail = payload?.message ?? payload?.data?.message ?? "Discord closed the connection";
      this.#logger?.warn?.(`[discord-ipc:${this.#source}] ${detail}`);
      this.#readyWaiter?.reject(fatalError(String(detail)));
      return;
    }
    if (op !== OP.FRAME) return;

    if (payload?.evt === "READY") {
      this.#readyWaiter?.resolve(payload);
      return;
    }
    if (payload?.evt === "ERROR" && this.#readyWaiter) {
      const nonce = payload?.nonce;
      if (typeof nonce !== "string" || !this.#pending.has(nonce)) {
        const detail = payload?.data?.message ?? "Discord rejected the handshake";
        this.#readyWaiter.reject(fatalError(String(detail)));
        return;
      }
    }
    const nonce = payload?.nonce;
    if (typeof nonce === "string" && this.#pending.has(nonce)) {
      this.#timing.ack(nonce);
      this.#pending.get(nonce).resolve(payload);
    }
  }


  #prune() {
    const cutoff = this.#timers.now() - this.#rateWindowMs;
    while (this.#sentAt.length > 0 && this.#sentAt[0] <= cutoff) this.#sentAt.shift();
  }

  #clearFlush() {
    if (this.#flushTimer === null) return;
    this.#timers.clearTimeout(this.#flushTimer);
    this.#flushTimer = null;
  }

  #scheduleFlush() {
    if (this.#flushTimer !== null) return;
    this.#prune();
    const wait = this.#sentAt.length === 0
      ? 1
      : Math.max(0, this.#sentAt[0] + this.#rateWindowMs - this.#timers.now()) + 1;
    const timer = this.#timers.setTimeout(() => {
      this.#flushTimer = null;
      this.#flush().catch((error) => {
        this.#logger?.error?.(`[discord-ipc:${this.#source}] flush failed: ${error?.message ?? error}`);
      });
    }, wait);
    timer?.unref?.();
    this.#flushTimer = timer;
  }

  async #flush() {
    if (this.#queued === undefined) return;
    if (!this.#ready) {
      this.#scheduleFlush();
      return;
    }
    const activity = this.#queued;
    this.#queued = undefined;
    const result = await this.#send(activity);
    if (!result.ok) {
      this.#logger?.warn?.(`[discord-ipc:${this.#source}] queued activity rejected: ${result.error}`);
    }
    if (this.#queued !== undefined) this.#scheduleFlush();
  }

  async #send(activity) {
    let reply;
    try {
      reply = await this.#request({
        cmd: "SET_ACTIVITY",
        args: { pid: this.#pid, activity: activity ?? null },
      });
    } catch (error) {
      return { ok: false, error: error?.kind ?? error?.message ?? String(error) };
    }

    if (reply?.evt === "ERROR" || reply?.evt === "INVALID") {
      return {
        ok: false,
        error: String(reply?.data?.message ?? reply?.message ?? "SET_ACTIVITY rejected"),
      };
    }

    this.#sentAt.push(this.#timers.now());
    const name = reply?.data?.name;
    if (typeof name === "string" && name.length > 0) this.#appName = name;
    return { ok: true, appName: this.#appName };
  }
}
