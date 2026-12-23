// The shared session store: ~/.aiphone/harnesses/<harness>/<conversation-id>.json
// (0600, directory 0700). Hooks, `wait`, `stop-catch` and the Codex daemon all
// meet here:
//
//   <id>.json         the conversation: cwd, harness pids, the /call-me session
//                     token it listens on, the inbound cursor, loop counters
//   <id>.listen.json  which background listener owns the conversation (newest wins)
//   <id>.lock         a short O_EXCL mutex around every read-modify-write
//
// Every delivery goes through claimEvents(), which re-reads the cursor under
// the mutex, so two readers of the same thread (a background `wait` and a
// Stop-hook catch, say) deliver each event exactly once.

import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import {
  HARNESSES,
  ancestry,
  pidAlive,
  processCommand,
  readJson,
  shortHash,
  sleepSync,
  stateDir,
  writeJsonPrivate,
} from "./util.mjs";
import { eventId } from "./events.mjs";

export function safeId(id) {
  return String(id ?? "")
    .replace(/[^A-Za-z0-9_.-]/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 128);
}

export function harnessDir(harness) {
  return join(stateDir(), "harnesses", safeId(harness) || "shell");
}

export function sessionPath(harness, id) {
  return join(harnessDir(harness), `${safeId(id)}.json`);
}

export function listenerPath(harness, id) {
  return join(harnessDir(harness), `${safeId(id)}.listen.json`);
}

function mutexPath(harness, id) {
  return join(harnessDir(harness), `${safeId(id)}.lock`);
}

export function withMutex(harness, id, fn) {
  mkdirSync(harnessDir(harness), { recursive: true, mode: 0o700 });
  const path = mutexPath(harness, id);
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        stale = Date.now() - statSync(path).mtimeMs > 10_000;
      } catch {}
      if (stale || Date.now() > deadline) {
        try {
          unlinkSync(path);
        } catch {}
        continue;
      }
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(path);
    } catch {}
  }
}

export function loadSession(harness, id) {
  return readJson(sessionPath(harness, id));
}

/** Read-modify-write one conversation under its mutex. `fn` mutates `rec` in place. */
export function updateSession(harness, id, fn) {
  return withMutex(harness, id, () => {
    const now = new Date().toISOString();
    const rec = loadSession(harness, id) || {
      v: 1,
      harness,
      conversation_id: String(id),
      created_at: now,
      cursor: 0,
    };
    const result = fn(rec);
    if (result === false) return rec;
    writeJsonPrivate(sessionPath(harness, id), rec);
    return rec;
  });
}

/** What a hook knows about its conversation: where it runs and which processes host it. */
export function touchFromHook(harness, parsed, extra = {}) {
  const pids = ancestry();
  return updateSession(harness, parsed.conversationId, (rec) => {
    if (parsed.cwd) rec.cwd = parsed.cwd;
    if (parsed.workspaces?.length) rec.workspaces = parsed.workspaces.slice(0, 8);
    if (parsed.transcriptPath) rec.transcript_path = parsed.transcriptPath;
    if (pids.length) rec.pids = pids;
    if (process.env.T3CODE_THREAD_ID) rec.t3_thread_id = process.env.T3CODE_THREAD_ID;
    rec.touched_at = new Date().toISOString();
    Object.assign(rec, extra);
  });
}

/**
 * Point the conversation at a /call-me session token. A new token starts at
 * `cursor` (fast-forwarded by the caller so old events are not replayed).
 */
export function adoptToken(harness, id, { token, source, cursor = 0, sessionNumber, ignoreBefore }) {
  let changed = false;
  updateSession(harness, id, (rec) => {
    if (rec.token === token) {
      if (sessionNumber && !rec.session_number) rec.session_number = sessionNumber;
      return sessionNumber ? undefined : false;
    }
    changed = true;
    rec.token = token;
    rec.token_source = source;
    rec.cursor = cursor;
    rec.cursor_token = token;
    rec.adopted_at = new Date().toISOString();
    if (ignoreBefore) rec.ignore_before = ignoreBefore;
    else delete rec.ignore_before;
    if (sessionNumber) rec.session_number = sessionNumber;
    else delete rec.session_number;
  });
  return changed;
}

/** Forget a token the server refused (401/404), only if it is still the current one. */
export function dropToken(harness, id, token) {
  updateSession(harness, id, (rec) => {
    if (rec.token !== token) return false;
    delete rec.token;
    delete rec.token_source;
    delete rec.session_number;
    rec.cursor = 0;
    delete rec.cursor_token;
  });
}

export function cursorFor(rec, token) {
  return rec && rec.cursor_token === token && Number.isInteger(rec.cursor) ? rec.cursor : 0;
}

/**
 * Exactly-once delivery. Under the mutex: keep only events past the saved
 * cursor, hand them to `deliver` (synchronous: print / build output), and
 * advance the cursor only after `deliver` returned. If `deliver` throws, the
 * cursor stays and the events come again.
 */
export function claimEvents(harness, id, token, events, nextCursor, deliver) {
  let fresh = [];
  withMutex(harness, id, () => {
    const rec = loadSession(harness, id);
    if (!rec || rec.token !== token) return;
    const base = cursorFor(rec, token);
    const ignoreBefore = rec.ignore_before ? Date.parse(rec.ignore_before) : 0;
    fresh = (events || []).filter((event) => {
      if (eventId(event) <= base) return false;
      if (ignoreBefore && createdAt(event) && createdAt(event) < ignoreBefore) return false;
      return true;
    });
    if (fresh.length) deliver(fresh);
    const top = Math.max(base, Number(nextCursor) || 0, ...fresh.map(eventId));
    if (top === base) return;
    rec.cursor = top;
    rec.cursor_token = token;
    if (fresh.length) rec.last_event_at = new Date().toISOString();
    writeJsonPrivate(sessionPath(harness, id), rec);
  });
  return fresh;
}

/** Server timestamps are naive UTC ISO strings; read them as UTC. */
function createdAt(event) {
  const raw = String(event?.created_at || "");
  if (!raw) return 0;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`;
  const parsed = Date.parse(iso.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(parsed) ? parsed : 0;
}

// --- the background listener lock (newest wins) -------------------------------

function ourProcess(pid) {
  return /callme-connect/.test(processCommand(pid));
}

/** Become the conversation's listener; a running older one is stopped. */
export function takeListener(harness, id, mode) {
  const path = listenerPath(harness, id);
  const old = readJson(path);
  if (old?.pid && old.pid !== process.pid && pidAlive(old.pid) && ourProcess(old.pid)) {
    try {
      process.kill(old.pid, "SIGTERM");
    } catch {}
  }
  const now = new Date().toISOString();
  writeJsonPrivate(path, { pid: process.pid, mode, started_at: now, beat_at: now });
}

export function ownsListener(harness, id) {
  return readJson(listenerPath(harness, id))?.pid === process.pid;
}

export function beatListener(harness, id) {
  const path = listenerPath(harness, id);
  const rec = readJson(path);
  if (rec?.pid !== process.pid) return false;
  rec.beat_at = new Date().toISOString();
  writeJsonPrivate(path, rec);
  return true;
}

/** A listener that is alive and beat recently, other than this process. */
export function liveListener(harness, id, maxAgeS = 120) {
  const rec = readJson(listenerPath(harness, id));
  if (!rec?.pid || rec.pid === process.pid || !pidAlive(rec.pid)) return null;
  const beat = Date.parse(rec.beat_at || rec.started_at || "");
  return Number.isFinite(beat) && Date.now() - beat < maxAgeS * 1_000 ? rec : null;
}

export function releaseListener(harness, id) {
  const path = listenerPath(harness, id);
  if (readJson(path)?.pid !== process.pid) return;
  try {
    unlinkSync(path);
  } catch {}
}

/** SessionEnd: stop whatever listens for this conversation. */
export function stopListener(harness, id) {
  const rec = readJson(listenerPath(harness, id));
  if (rec?.pid && rec.pid !== process.pid && pidAlive(rec.pid) && ourProcess(rec.pid)) {
    try {
      process.kill(rec.pid, "SIGTERM");
    } catch {}
  }
}

// --- which conversation is this `wait` for? -----------------------------------

const ENV_CONVERSATION = [
  ["cursor", "CURSOR_CONVERSATION_ID"],
  ["antigravity", "ANTIGRAVITY_CONVERSATION_ID"],
  ["codex", "CODEX_THREAD_ID"],
  ["copilot", "COPILOT_SESSION_ID"],
];

export function detectHarness(env = process.env) {
  if (env.CURSOR_CONVERSATION_ID || env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return "cursor";
  if (Object.keys(env).some((k) => k.startsWith("ANTIGRAVITY_"))) return "antigravity";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_MANAGED_BY_NPM) return "codex";
  if (Object.keys(env).some((k) => k.startsWith("COPILOT_"))) return "copilot";
  return "";
}

function parseSessionRef(ref, harness) {
  const text = String(ref || "");
  const slash = text.indexOf("/");
  if (slash > 0 && HARNESSES.includes(text.slice(0, slash))) {
    return { harness: text.slice(0, slash), id: text.slice(slash + 1) };
  }
  return { harness: harness || detectHarness() || "shell", id: text };
}

function within(dir, cwd) {
  if (!dir || !cwd) return false;
  return cwd === dir || cwd.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

/**
 * Resolve the conversation a background command belongs to, with no secret
 * on its command line: explicit flag, the harness's own env var, then the
 * nearest harness process the hooks recorded (ties: same workspace, newest).
 */
export function resolveSession({ harness = "", session = "", cwd = process.cwd(), env = process.env } = {}) {
  if (session) return { ...parseSessionRef(session, harness), how: "flag" };
  if (env.CALLME_CONNECT_SESSION) return { ...parseSessionRef(env.CALLME_CONNECT_SESSION, harness), how: "env" };
  for (const [h, name] of ENV_CONVERSATION) {
    if (env[name] && (!harness || harness === h)) return { harness: h, id: env[name], how: "harness-env" };
  }

  const mine = ancestry();
  const now = Date.now();
  let best = null;
  for (const h of harness ? [harness] : HARNESSES) {
    let names = [];
    try {
      names = readdirSync(harnessDir(h));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json") || name.endsWith(".listen.json") || name.endsWith(".tmp")) continue;
      const rec = readJson(join(harnessDir(h), name));
      if (!rec?.conversation_id) continue;
      const touched = Date.parse(rec.touched_at || rec.created_at || "") || 0;
      if (now - touched > 7 * 86_400_000) continue;
      const pids = Array.isArray(rec.pids) ? rec.pids : [];
      const depth = mine.findIndex((pid) => pids.includes(pid));
      const cwdMatch = within(rec.cwd, cwd) || (rec.workspaces || []).some((w) => within(w, cwd));
      if (depth < 0 && !(cwdMatch && now - touched < 86_400_000)) continue;
      const score = [depth < 0 ? 99 : depth, cwdMatch ? 0 : 1, -touched];
      if (!best || compare(score, best.score) < 0) best = { harness: h, id: rec.conversation_id, score };
    }
  }
  if (best) return { harness: best.harness, id: best.id, how: "process" };
  const h = harness || detectHarness(env) || "shell";
  return { harness: h, id: `cwd-${shortHash(cwd)}`, how: "cwd" };
}

function compare(a, b) {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
