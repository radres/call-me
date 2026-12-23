// `callme-connect codex-daemon`: one Codex thread's phone listener.
//
// Codex hooks cannot wake an idle thread, but Codex's app-server can: a client
// on its control socket (WebSocket over a UNIX socket, JSON-RPC) may start a
// turn. The daemon:
//
//   - never polls Codex. The app-server broadcasts `thread/status/changed` to
//     every client, so idle/active is event-driven, and the daemon does not
//     subscribe to the thread (which would keep it loaded) unless it must
//     resume an unloaded one to deliver;
//   - long-polls /call-me for the paired human's texts and voice notes (the
//     only thing it ever reads; it never texts or rings);
//   - delivers them with `turn/start` when the thread is idle, or with
//     `turn/steer` into the running turn when steering is on, else holds them
//     until the thread goes idle;
//   - advances the /call-me cursor only once the turn started (a turn started
//     from systemError: once it completed), so a failed wake is retried with a
//     capped backoff and nothing is lost or delivered twice;
//   - reconnects when the socket drops, and exits when the thread is closed,
//     archived or deleted, a newer daemon takes over, the socket stays gone,
//     or its lease runs out (nobody used the thread for CALLME_CODEX_LEASE_S).

import net from "node:net";
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getEvents } from "./api.mjs";
import { eventId, humanEvents, wakeText } from "./events.mjs";
import { ensureToken } from "./link.mjs";
import { CLI_PATH } from "./shim.mjs";
import {
  beatListener,
  cursorFor,
  dropToken,
  liveListener,
  loadSession,
  ownsListener,
  releaseListener,
  resolveSession,
  takeListener,
  updateSession,
} from "./store.mjs";
import {
  VERSION,
  isFile,
  isSocket,
  listeningOn,
  numberFromEnv,
  pairedNumber,
  readConfig,
  sleep,
  t3Bridged,
} from "./util.mjs";
import { FrameDecoder, clientHandshake, encodeFrame } from "./ws.mjs";

function codexHome() {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

function expandHome(path) {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/**
 * The app-server control socket: CALLME_CODEX_SOCKET, config `codex_socket`,
 * else the one socket found in $CODEX_HOME (depth 2).
 */
export function codexSocket() {
  const explicit = process.env.CALLME_CODEX_SOCKET || readConfig().codex_socket;
  if (explicit) {
    const path = expandHome(String(explicit).replace(/^unix:\/\//, ""));
    return isSocket(path) ? path : "";
  }
  const found = [];
  const scan = (dir, depth) => {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (isSocket(path)) found.push(path);
      else if (depth > 0 && !name.startsWith(".") && !["sessions", "log", "logs", "archived_sessions"].includes(name)) scan(path, depth - 1);
    }
  };
  scan(codexHome(), 1);
  found.sort((a, b) => Number(/app-server/.test(b)) - Number(/app-server/.test(a)));
  return found[0] || "";
}

function authToken(tokenFile) {
  const file =
    tokenFile ||
    process.env.CALLME_CODEX_TOKEN_FILE ||
    readConfig().codex_token_file ||
    join(codexHome(), "app-server-token");
  const path = expandHome(String(file));
  if (!isFile(path)) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export class RpcError extends Error {
  constructor(error) {
    super(error?.message || "app-server error");
    this.code = error?.code;
  }
}

/** A JSON-RPC client on Codex's app-server socket: WebSocket (default) or JSONL. */
export class AppServerClient {
  constructor(socket, transport) {
    this.socket = socket;
    this.transport = transport;
    this.nextId = 1;
    this.pending = new Map();
    this.onNotification = () => {};
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  static async connect(path, { transport = "ws", token = "", timeoutMs = 5_000 } = {}) {
    const socket = net.createConnection({ path });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("connect timed out"));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const client = new AppServerClient(socket, transport);
    let rest = Buffer.alloc(0);
    if (transport === "ws") {
      rest = await clientHandshake(socket, { headers: token ? { Authorization: `Bearer ${token}` } : {}, timeoutMs });
    }
    client.attach(rest);
    return client;
  }

  attach(rest) {
    const socket = this.socket;
    if (this.transport === "ws") {
      const decoder = new FrameDecoder();
      this.onData = (chunk) => {
        for (const frame of decoder.push(chunk)) {
          if (frame.opcode === 0x1 || frame.opcode === 0x2) this.message(frame.payload.toString("utf8"));
          else if (frame.opcode === 0x9) socket.write(encodeFrame(frame.payload, { opcode: 0xa }));
          else if (frame.opcode === 0x8) socket.end();
        }
      };
    } else {
      let buf = "";
      this.onData = (chunk) => {
        buf += chunk.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) this.message(line);
        }
      };
    }
    socket.on("data", this.onData);
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("socket closed"));
      }
      this.pending.clear();
      this.resolveClosed();
    });
    if (rest.length) this.onData(rest);
  }

  message(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new RpcError(msg.error));
      else waiter.resolve(msg.result ?? {});
      return;
    }
    // A server -> client request (an approval, say) is the TUI's to answer:
    // this client never answers one, so it can never approve or deny anything.
    if (msg?.method && msg.id === undefined) this.onNotification(msg);
  }

  send(obj) {
    const text = JSON.stringify(obj);
    if (this.transport === "ws") this.socket.write(encodeFrame(text, { mask: true }));
    else this.socket.write(`${text}\n`);
  }

  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.send(params === undefined ? { method } : { method, params });
  }

  async initialize() {
    const result = await this.request("initialize", {
      clientInfo: { name: "callme_connect", title: "/call-me connector", version: VERSION },
      capabilities: { experimentalApi: true },
    });
    this.notify("initialized");
    return result;
  }

  close() {
    try {
      if (this.transport === "ws") this.socket.write(encodeFrame(Buffer.alloc(0), { opcode: 0x8 }));
    } catch {}
    this.socket.destroy();
  }
}

function statusType(status) {
  if (!status) return "";
  if (typeof status === "string") return status;
  return typeof status.type === "string" ? status.type : "";
}

const BATCH = 20;

export class CodexDaemon {
  constructor({ id, socketPath, threadId, transport = "ws", token = "", steer = false }) {
    this.harness = "codex";
    this.id = id;
    this.socketPath = socketPath;
    this.threadId = threadId;
    this.transport = transport;
    this.authToken = token;
    this.steer = steer;
    this.status = "";
    this.activeFlags = [];
    this.activeTurn = null;
    this.queue = []; // [{text, top}]
    this.pendingTop = 0; // a cursor past non-human events, saved once the queue drains
    this.inflight = false;
    this.awaitTurn = null; // a turn started from systemError: ack when it completes
    this.ourTurns = new Set();
    this.resumedByUs = false;
    this.client = null;
    this.connected = false;
    this.stopping = false;
    this.stopReason = "";
    this.retryMs = numberFromEnv("CALLME_CODEX_RETRY_MS", 2_000);
    this.retryMax = numberFromEnv("CALLME_CODEX_RETRY_MAX_MS", 60_000);
    this.retryAt = 0;
    this.retryTimer = null;
    this.lastUsed = Date.now();
    this.lastConnected = Date.now();
    this.listenToken = "";
    this.abort = new AbortController();
    this.connectWaiters = [];
  }

  log(...args) {
    if (process.env.CALLME_CONNECT_DEBUG) process.stderr.write(`[codex-daemon ${this.id}] ${args.join(" ")}\n`);
  }

  stop(reason) {
    if (this.stopping) return;
    this.stopping = true;
    this.stopReason = reason;
    this.log("stop:", reason);
    this.abort.abort();
    clearTimeout(this.retryTimer);
    this.client?.close();
    for (const resolve of this.connectWaiters.splice(0)) resolve();
  }

  async run() {
    await Promise.all([this.connectLoop(), this.pollLoop()]);
    return this.stopReason;
  }

  waitConnected(ms) {
    if (this.connected || this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.connectWaiters.push(done);
    });
  }

  async connectLoop() {
    const backoffMin = numberFromEnv("CALLME_CODEX_BACKOFF_MS", 1_000);
    const reconnectWindow = numberFromEnv("CALLME_CODEX_RECONNECT_S", 600) * 1_000;
    let backoff = backoffMin;
    while (!this.stopping) {
      if (!ownsListener(this.harness, this.id)) {
        this.stop("replaced");
        break;
      }
      try {
        const client = await AppServerClient.connect(this.socketPath, { transport: this.transport, token: this.authToken });
        client.onNotification = (msg) => this.onNotification(msg);
        this.client = client;
        await client.initialize();
        await this.refreshStatus();
        backoff = backoffMin;
        this.connected = true;
        this.lastConnected = Date.now();
        for (const resolve of this.connectWaiters.splice(0)) resolve();
        this.log("connected, status", this.status || "unknown");
        this.deliver();
        await client.closed;
        this.log("socket closed");
      } catch (error) {
        this.log("connect failed:", error.message);
        this.client?.close();
      }
      this.connected = false;
      this.client = null;
      this.inflight = false;
      this.resumedByUs = false;
      if (this.stopping) break;
      if (Date.now() - this.lastConnected > reconnectWindow) {
        this.stop("socket gone");
        break;
      }
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }

  async refreshStatus() {
    try {
      const out = await this.client.request("thread/read", { threadId: this.threadId });
      this.status = statusType(out?.thread?.status) || "unknown";
      return;
    } catch (error) {
      this.log("thread/read failed:", error.message);
    }
    // The hook's session id may not be the thread id: find the thread by either.
    try {
      const cwd = loadSession(this.harness, this.id)?.cwd;
      const out = await this.client.request("thread/list", { limit: 50, sortKey: "updated_at", ...(cwd ? { cwd } : {}) });
      const thread = (out?.data || []).find((t) => t?.id === this.threadId || t?.sessionId === this.threadId);
      if (thread) {
        this.threadId = thread.id;
        this.status = statusType(thread.status) || "unknown";
        updateSession(this.harness, this.id, (rec) => {
          rec.thread_id = thread.id;
        });
        return;
      }
    } catch (error) {
      this.log("thread/list failed:", error.message);
    }
    this.status = "unknown";
  }

  onNotification({ method, params = {} }) {
    const tid = params.threadId ?? params.thread?.id ?? params.turn?.threadId;
    if (tid && tid !== this.threadId) return;
    switch (method) {
      case "thread/status/changed":
        if (!tid) return;
        this.status = statusType(params.status);
        this.activeFlags = Array.isArray(params.status?.activeFlags) ? params.status.activeFlags : [];
        if (this.status === "idle") {
          // The user's own turn succeeded: a failed wake may try again now.
          this.retryAt = 0;
        }
        this.deliver();
        return;
      case "turn/started": {
        const turnId = params.turn?.id || null;
        this.activeTurn = turnId;
        if (turnId && !this.ourTurns.has(turnId)) this.lastUsed = Date.now();
        this.deliver();
        return;
      }
      case "turn/completed": {
        const turn = params.turn || {};
        if (this.awaitTurn && turn.id === this.awaitTurn.id) {
          const waited = this.awaitTurn;
          this.awaitTurn = null;
          if (turn.status === "completed") this.ack(waited.count, waited.top);
          else this.backoff();
        }
        if (turn.id && this.ourTurns.has(turn.id) && this.resumedByUs) {
          this.resumedByUs = false;
          this.client?.request("thread/unsubscribe", { threadId: this.threadId }).catch(() => {});
        }
        if (!turn.id || turn.id === this.activeTurn) this.activeTurn = null;
        this.deliver();
        return;
      }
      case "thread/closed":
      case "thread/archived":
      case "thread/deleted":
        if (tid) this.stop(method);
        return;
      default:
    }
  }

  backoff() {
    this.retryAt = Date.now() + this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, this.retryMax);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.deliver(), this.retryAt - Date.now() + 10);
  }

  /** Advance the /call-me cursor past the first `count` queued wakes. */
  ack(count, top) {
    this.queue.splice(0, count);
    let cursor = top;
    if (!this.queue.length && !this.awaitTurn) {
      cursor = Math.max(cursor, this.pendingTop);
      this.pendingTop = 0;
    }
    this.saveCursor(cursor);
    this.lastUsed = Date.now();
    this.retryMs = numberFromEnv("CALLME_CODEX_RETRY_MS", 2_000);
  }

  saveCursor(cursor) {
    const token = this.listenToken;
    updateSession(this.harness, this.id, (rec) => {
      if (rec.token !== token) return false;
      const base = cursorFor(rec, token);
      if (cursor <= base) return false;
      rec.cursor = cursor;
      rec.cursor_token = token;
      rec.last_event_at = new Date().toISOString();
    });
  }

  deliver() {
    this.deliverNow().catch((error) => this.log("deliver failed:", error.message));
  }

  async deliverNow() {
    if (this.stopping || this.inflight || !this.connected || !this.client || !this.queue.length || this.awaitTurn) return;
    if (Date.now() < this.retryAt) return; // the backoff timer calls again
    const batch = this.queue.slice(0, BATCH);
    const text = batch.map((item) => item.text).join("\n");
    const top = batch[batch.length - 1].top;
    const input = [{ type: "text", text }];
    const status = this.status;
    const client = this.client;
    this.inflight = true;
    try {
      if (status === "active") {
        const approval = this.activeFlags.includes("waitingOnApproval");
        if (!this.steer || !this.activeTurn || approval) return; // wait for idle
        await client.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.activeTurn, input });
        this.log("steered", batch.length);
        this.ack(batch.length, top);
        return;
      }
      if (status === "notLoaded") {
        await client.request("thread/resume", { threadId: this.threadId, excludeTurns: true });
        this.resumedByUs = true;
      }
      const out = await client.request("turn/start", { threadId: this.threadId, input });
      const turnId = out?.turn?.id || null;
      if (turnId) this.ourTurns.add(turnId);
      this.log("turn/start", turnId, "from", status || "unknown");
      if (status === "systemError" && turnId) this.awaitTurn = { id: turnId, count: batch.length, top };
      else this.ack(batch.length, top);
    } catch (error) {
      this.log(`wake failed (${error.message}); retrying in ${this.retryMs} ms`);
      this.backoff();
    } finally {
      this.inflight = false;
    }
    if (this.queue.length && !this.awaitTurn && this.status !== "active") this.deliver();
  }

  leaseExpired() {
    if (this.queue.length || this.awaitTurn || this.status === "active") return false;
    const leaseMs = numberFromEnv("CALLME_CODEX_LEASE_S", 6 * 3_600) * 1_000;
    const touched = Date.parse(loadSession(this.harness, this.id)?.touched_at || "") || 0;
    return Date.now() - Math.max(touched, this.lastUsed) > leaseMs;
  }

  async pollLoop() {
    const pollWait = numberFromEnv("CALLME_POLL_WAIT_S", 50);
    const idleMs = numberFromEnv("CALLME_IDLE_CHECK_MS", 10_000);
    let backoff = 2_000;
    while (!this.stopping) {
      if (!ownsListener(this.harness, this.id)) {
        this.stop("replaced");
        break;
      }
      beatListener(this.harness, this.id);
      if (this.leaseExpired()) {
        this.stop("lease");
        break;
      }
      if (!this.connected) {
        await this.waitConnected(5_000);
        continue;
      }
      const number = pairedNumber();
      if (!number || !listeningOn()) {
        await sleep(idleMs);
        continue;
      }
      const token = await ensureToken(this.harness, this.id);
      if (!token) {
        await sleep(idleMs);
        continue;
      }
      if (token !== this.listenToken) {
        // The thread moved to another /call-me session (the agent used the MCP tools).
        this.listenToken = token;
        this.queue = [];
        this.pendingTop = 0;
        this.awaitTurn = null;
      }
      const saved = cursorFor(loadSession(this.harness, this.id), token);
      const queuedTop = this.queue.length ? this.queue[this.queue.length - 1].top : 0;
      const cursor = Math.max(saved, queuedTop, this.pendingTop, this.awaitTurn?.top || 0);
      let res;
      const polledAt = Date.now();
      try {
        res = await getEvents({ token, cursor, wait: pollWait, to: number, harness: this.harness, signal: this.abort.signal });
        backoff = 2_000;
      } catch (error) {
        if (this.stopping) break;
        if (error.status === 401 || error.status === 404) dropToken(this.harness, this.id, token);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
        continue;
      }
      if (this.stopping || token !== this.listenToken) continue;
      const fresh = res.events.filter((event) => eventId(event) > cursor);
      const human = humanEvents(fresh, number);
      const top = Math.max(cursor, res.cursor, ...fresh.map(eventId));
      if (human.length) {
        this.queue.push({ text: wakeText(human, token), top });
        this.deliver();
      } else if (top > cursor) {
        if (!this.queue.length && !this.awaitTurn) this.saveCursor(top);
        else this.pendingTop = Math.max(this.pendingTop, top);
      }
      if (!human.length && Date.now() - polledAt < 500) await sleep(1_000);
    }
  }
}

export async function runCodexDaemon({ session = "", socket = "", thread = "", transport = "", tokenFile = "", steer } = {}) {
  const { id } = resolveSession({ harness: "codex", session });
  const socketPath = socket || codexSocket();
  if (!socketPath) return 0;
  const rec = loadSession("codex", id);
  const daemon = new CodexDaemon({
    id,
    socketPath,
    threadId: thread || rec?.thread_id || id,
    transport: transport || process.env.CALLME_CODEX_TRANSPORT || readConfig().codex_transport || "ws",
    token: authToken(tokenFile),
    steer: steer ?? (process.env.CALLME_CODEX_STEER === "1" || readConfig().codex_steer === true),
  });
  takeListener("codex", id, "codex-daemon");
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => daemon.stop(signal));
  try {
    await daemon.run();
  } finally {
    releaseListener("codex", id);
  }
  return 0;
}

/** Start the daemon for a Codex conversation, detached, unless one already runs. */
export function maybeSpawnCodexDaemon(id) {
  if (t3Bridged() || !listeningOn() || !pairedNumber()) return false;
  if (!codexSocket()) return false;
  if (liveListener("codex", id)) return false;
  let recent = false;
  updateSession("codex", id, (rec) => {
    const last = Date.parse(rec.daemon_spawned_at || "") || 0;
    if (Date.now() - last < 30_000) {
      recent = true;
      return false;
    }
    rec.daemon_spawned_at = new Date().toISOString();
  });
  if (recent) return false;
  try {
    const child = spawn(process.execPath, [CLI_PATH, "codex-daemon", "--session", id], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
