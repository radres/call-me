// Shared /call-me config/state helpers for the Claude Code plugin.
//
// The paired human's number has ONE home: ~/.aiphone/config.json. Every entry
// point (this plugin's MCP server, its monitor, and the `callme` CLI) reads it
// through the same precedence rules, so pairing once from any of them teaches
// all the others — including sessions that are already running.
//
// Imported by the MCP server (server/), the hooks, the monitors and the listener.

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_VERSION = 1;

const SERVICE = "https://callmemcp.com/aiphone";

/**
 * The /call-me service: the only host this plugin ever contacts. AIPHONE_API can
 * point it at a test server on this same computer, and at nothing else.
 */
export function apiBase() {
  const override = process.env.AIPHONE_API || "";
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(override)
    ? override.replace(/\/$/, "")
    : SERVICE;
}

let pluginVersionCache;

/** This plugin's version, read from its manifest (.claude-plugin/plugin.json). */
export function pluginVersion() {
  if (pluginVersionCache === undefined) {
    let manifest = null;
    try {
      manifest = readJson(fileURLToPath(new URL("../.claude-plugin/plugin.json", import.meta.url)));
    } catch {}
    pluginVersionCache = typeof manifest?.version === "string" ? manifest.version : "";
  }
  return pluginVersionCache;
}

/**
 * What the hooks and the monitor send as `x-callme-client`. The server keeps the
 * last non-empty value on the session and names the agent's harness after the
 * part before the "/" (server call_backoff.harness), which the Switchboard groups
 * by. So every part of this plugin says "claude-code/<version>", as the MCP server
 * does, and the role goes after a space: a bare "claude-code-listener" (up to
 * 0.11.2) made an idle session a different agent from the same session at work.
 */
export function callmeClientHeader(role) {
  return `claude-code/${pluginVersion() || "0"}${role ? ` (${role})` : ""}`;
}

export function normalizeNumber(value) {
  return String(value ?? "").replace(/\D/g, "");
}

export function isValidNumber(value) {
  return /^\d{10}$/.test(normalizeNumber(value));
}

/** 584-158-6160 — the grouping the iPhone app shows, so it reads back the same. */
export function displayNumber(value) {
  const n = normalizeNumber(value);
  return n.length === 10 ? `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}` : n;
}

export function stateDir() {
  return process.env.AIPHONE_STATE_DIR || join(homedir(), ".aiphone");
}

export function configPath() {
  return join(stateDir(), "config.json");
}

/**
 * Per-session state file key. The MCP server and the monitor MUST agree on this
 * or they read two different threads for one Claude.
 */
export function stateFileFor({ projectDir } = {}) {
  const claudeSessionId = (process.env.CLAUDE_CODE_SESSION_ID || "").replace(/[^A-Za-z0-9-]/g, "");
  if (claudeSessionId) return join(stateDir(), `claude-session-${claudeSessionId}.json`);
  const dir = projectDir || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return join(stateDir(), `claude-channel-${dir.replace(/[^A-Za-z0-9]+/g, "-")}.json`);
}

/**
 * The session key a HOOK should use, given its payload's session_id.
 *
 * Usually that id is the key. A session that Remote Control spawned
 * (`claude --print --resume=<cse_ URL>`) is the exception: its MCP servers get
 * one CLAUDE_CODE_SESSION_ID and its hooks another (2026-11-04, Claude Code
 * 2.1.302). The MCP server then saves the thread as claude-session-<A>.json and
 * the hook asks for <B>, finds nothing, and the listener never starts. Both run
 * under the same claude process, though, and the MCP server records that pid in
 * the thread file (claude_pid), so a hook whose own id has no file looks for the
 * file of its claude and uses that file's key.
 */
export function hookSessionKey(sessionId) {
  const id = String(sessionId || "").replace(/[^A-Za-z0-9-]/g, "");
  if (id && existsQuiet(join(stateDir(), `claude-session-${id}.json`))) return id;
  return keyForClaudePids(hookClaudePids()) || id;
}

/** Hooks run as `sh -c node …` under claude: the claude is the parent or the grandparent. */
function hookClaudePids() {
  const pids = [process.ppid];
  try {
    const grand = Number(
      execFileSync("ps", ["-o", "ppid=", "-p", String(process.ppid)], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
    if (grand > 1) pids.push(grand);
  } catch {}
  return pids.filter((pid) => pid > 1);
}

function keyForClaudePids(pids) {
  if (!pids.length) return "";
  let best = { key: "", mtime: 0 };
  let names = [];
  try {
    names = readdirSync(stateDir());
  } catch {
    return "";
  }
  for (const name of names) {
    const m = /^claude-session-([A-Za-z0-9-]+)\.json$/.exec(name);
    if (!m) continue;
    const file = join(stateDir(), name);
    if (!pids.includes(readJson(file)?.claude_pid)) continue;
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {}
    if (mtime >= best.mtime) best = { key: m[1], mtime };
  }
  return best.key;
}

function existsQuiet(file) {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The key every per-session file in ~/.aiphone hangs off: the Claude session id
 * when the host provides one, else the project path.
 *
 * The Stop hook must pass the session id from its payload (a hook process is not
 * guaranteed to inherit CLAUDE_CODE_SESSION_ID); the monitor and the MCP server
 * get it from the env. Both must land on the SAME string or the hook arms a
 * waiter no monitor is watching.
 */
export function stateKey({ sessionId, projectDir } = {}) {
  const id = String(sessionId ?? process.env.CLAUDE_CODE_SESSION_ID ?? "").replace(
    /[^A-Za-z0-9-]/g,
    "",
  );
  if (id) return id;
  const dir = projectDir || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return dir.replace(/[^A-Za-z0-9]+/g, "-");
}

/**
 * Has the human asked to be reminded in EVERY session, not just ones that have
 * already used /call-me? Off by default: the reminder is then scoped to sessions
 * that opted in by using the skill. Onboarding turns it on for humans who are
 * usually away from the keyboard and say yes to it (the settings tool,
 * remind_every_session), which is what makes the backstop work in a session that
 * would otherwise never mention /call-me.
 */
export function alwaysRemind() {
  return readConfig()?.always_remind === true;
}

/**
 * Where a session records that it just reached the human. The Stop hook reads it
 * to stay quiet when the model already texted or called during the same turn.
 * Keyed the same way as stateFileFor(), so the hook can derive it from the hook
 * payload's session_id without inheriting CLAUDE_CODE_SESSION_ID.
 */
export function reachStampPath(stateKey) {
  return join(stateDir(), `claude-reach-${stateKey}.json`);
}

// --- the answer waiter -----------------------------------------------------
//
// The Stop hook does not reach for the phone the moment a question is parked:
// the human may simply be at the keyboard about to type. It ARMS a waiter (this
// file) and lets the turn end, which is what gives them the grace window. The
// waiter monitor watches the arm file and, if the window closes with no answer,
// wakes the model so IT can dial. Hooks remind, models dial — arming keeps that
// rule intact while adding the wait the rule used to skip.

/** The armed waiter for one session: {armed_at, grace_s, question, armed_by}. */
export function awaitPath(stateKey) {
  return join(stateDir(), `claude-await-${stateKey}.json`);
}

/** The waiter monitor's liveness heartbeat, so the hook knows if anyone is watching. */
export function waiterHeartbeatPath(stateKey) {
  return join(stateDir(), `claude-waiter-${stateKey}.json`);
}

/**
 * Is a waiter monitor watching this session right now? When it is not (monitors
 * unsupported, disabled, or still starting) the Stop hook must fall back to
 * reminding immediately — a grace period nobody is timing is just silence.
 */
export function waiterAlive(stateKey, maxAgeS = 45) {
  return stampFresh(waiterHeartbeatPath(stateKey), maxAgeS);
}

/**
 * `armedBy` records WHO decided to wait, and the two are not equal:
 *
 *   "hook"  — the Stop hook guessed from the shape of the final message. A
 *             heuristic, so every later Stop re-decides and may drop it.
 *   "model" — the model called the wait_for_answer tool. It knows whether it
 *             actually parked something and how long the answer is worth waiting
 *             for, so nothing downstream second-guesses it (see the Stop hook).
 */
export function armWaiter(stateKey, { question = "", graceS, armedBy = "hook" } = {}) {
  try {
    writeJsonPrivate(awaitPath(stateKey), {
      armed_at: Date.now(),
      grace_s: Number.isFinite(graceS) ? graceS : answerGraceSeconds(),
      question: String(question || "").replace(/\s+/g, " ").trim().slice(0, 400),
      armed_by: armedBy === "model" ? "model" : "hook",
    });
    return true;
  } catch {
    return false;
  }
}

export function readWaiter(stateKey) {
  const armed = readJson(awaitPath(stateKey));
  return Number.isFinite(armed?.armed_at) ? armed : null;
}

/** Did the model arm this window itself, rather than the hook guessing? */
export function modelArmed(armed) {
  return armed?.armed_by === "model";
}

/**
 * Has the grace window closed? Shared so the hook and the monitor cannot drift
 * on the one comparison that decides whether a phone rings.
 */
export function waiterLapsed(armed, nowMs = Date.now()) {
  if (!Number.isFinite(armed?.armed_at)) return true;
  return nowMs - armed.armed_at >= Math.max(0, Number(armed.grace_s) || 0) * 1_000;
}

/**
 * Bounds for a model-chosen wait. The floor stops a 1s "wait" that is really
 * just an instant page; the ceiling keeps the window inside the monitor's own
 * staleness guard, so an armed waiter always either fires or is dropped as old.
 */
export const MODEL_WAIT_MIN_S = 15;
export const MODEL_WAIT_MAX_S = 3_600;

export function clampModelWait(seconds) {
  const parsed = Number.parseInt(seconds ?? "", 10);
  if (!Number.isFinite(parsed)) return answerGraceSeconds();
  return Math.min(MODEL_WAIT_MAX_S, Math.max(MODEL_WAIT_MIN_S, parsed));
}

/** Disarm: the human answered, the session ended, or the turn parked nothing. */
export function clearWaiter(stateKey) {
  try {
    unlinkSync(awaitPath(stateKey));
    return true;
  } catch {
    return false;
  }
}

/**
 * How long the human gets to answer at the keyboard before the model is woken to
 * phone them. env override -> config.json (answer_grace_s) -> 2 minutes.
 * 0 disables the wait, i.e. remind at the instant the turn ends.
 */
export function answerGraceSeconds() {
  const env = Number.parseInt(process.env.CALLME_ANSWER_GRACE ?? "", 10);
  if (Number.isFinite(env) && env >= 0) return env;
  const stored = readConfig()?.answer_grace_s;
  if (Number.isFinite(stored) && stored >= 0) return stored;
  return 120;
}

// --- mtime-only stamps (shared by the hook and the waiter monitor) ----------

/** ~/.aiphone/hook-stamps/<name>-<stateKey> — the file's mtime IS the value. */
export function hookStampPath(name, stateKey) {
  return join(stateDir(), "hook-stamps", `${name}-${stateKey}`);
}

export function stampFresh(file, seconds) {
  try {
    return Date.now() - statSync(file).mtimeMs < seconds * 1000;
  } catch {
    return false;
  }
}

export function touchStamp(file) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${new Date().toISOString()}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// --- the idle listener (listener/listen.mjs) ---------------------------------
//
// A background Stop/SessionStart hook that long-polls this session's events
// while the session sits idle, and wakes it when the human texts or calls. It
// reads the same events as the inbox monitor, so it steps aside while that one
// delivers. The monitor says so with a heartbeat rather than a flag: a heartbeat
// goes stale by itself when the monitor dies, a flag would strand the session
// with nobody listening.

/** The inbox monitor's "I am delivering this session's events" heartbeat. */
export function monitorBeatPath(stateKey) {
  return join(stateDir(), `claude-monbeat-${stateKey}.json`);
}

export function monitorAlive(stateKey, maxAgeS = 30) {
  return stampFresh(monitorBeatPath(stateKey), maxAgeS);
}

export function beatMonitor(stateKey) {
  return touchStamp(monitorBeatPath(stateKey));
}

/** Which listener process owns this session: `{pid, started_at}`. */
export function listenerLockPath(stateKey) {
  return join(stateDir(), `claude-listen-${stateKey}.json`);
}

// --- naming the thread after the first prompt (hooks/title-nudge.mjs) ----------
// `{titled, nudges}`: the MCP server sets titled when set_title succeeds; the
// UserPromptSubmit hook counts how often it asked the model to call it.
export function titledPath(stateKey) {
  return join(stateDir(), `claude-titled-${stateKey}.json`);
}

export function readTitled(stateKey) {
  return readJson(titledPath(stateKey)) || { titled: false, nudges: 0 };
}

export function markTitled(stateKey) {
  writeJsonPrivate(titledPath(stateKey), { ...readTitled(stateKey), titled: true });
}

export function noteTitleNudge(stateKey) {
  const now = readTitled(stateKey);
  writeJsonPrivate(titledPath(stateKey), { ...now, nudges: (Number(now.nudges) || 0) + 1 });
}

/** Listening is on unless the human turned it off. */
export function listeningOn() {
  return process.env.CALLME_NO_LISTEN !== "1" && readConfig()?.listen !== false;
}

/**
 * Does the human want EVERY Claude Code session listed in their app, not only the
 * ones that used /call-me? Off unless they said yes: naming a session sends the
 * service a title and a one-sentence summary (hooks/title-nudge.mjs).
 */
export function listSessions() {
  return readConfig()?.list_sessions === true && listeningOn();
}

/**
 * Where the inbound cursor lives. The monitor and the idle listener share it on
 * purpose: each resumes where the other stopped instead of replaying the thread.
 * The filename keeps its original `claude-monitor-` prefix so already-running
 * installs keep their place across this upgrade.
 */
export function inboundCursorPath(stateKey) {
  return join(stateDir(), `claude-monitor-${stateKey}.json`);
}

/** Note that the human was just contacted, for reachStampPath() readers. */
export function markReachedOut(stateKey, kind) {
  try {
    writeJsonPrivate(reachStampPath(stateKey), { at: Date.now(), kind });
  } catch {
    // Best effort: a missed stamp only costs a redundant reminder.
  }
}

/** Write JSON atomically at 0600. A writeFileSync mode arg won't fix an existing file. */
export function writeJsonPrivate(file, data) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function readConfig() {
  const cfg = readJson(configPath());
  return cfg && typeof cfg === "object" ? cfg : null;
}

export function writeConfig(patch) {
  const cfg = readConfig() || { version: CONFIG_VERSION };
  const next = { ...cfg, ...patch, version: CONFIG_VERSION, updated_at: new Date().toISOString() };
  if (next.user_number) next.display = displayNumber(next.user_number);
  delete next.api; // product rule: no API base ever lands in user config
  writeJsonPrivate(configPath(), next);
  return next;
}

/**
 * Resolve the paired human's number.
 *
 *   1. CALLME_USER_NUMBER env — hard override, never persisted
 *   2. config.json, after reconciling the plugin-UI seed
 *      (no config -> seed it; seed changed -> the user edited /plugin, adopt it)
 *   3. this session's own legacy state file -> promoted into config.json
 *
 * Returns { number, source } with number === "" when unpaired.
 */
export function resolveUserNumber({ projectDir } = {}) {
  const override = normalizeNumber(process.env.CALLME_USER_NUMBER || "");
  if (isValidNumber(override)) return { number: override, source: "env" };

  const seed = normalizeNumber(
    process.env.CLAUDE_PLUGIN_OPTION_user_number ||
      process.env.CLAUDE_PLUGIN_OPTION_USER_NUMBER ||
      process.env.AIPHONE_USER_NUMBER ||
      "",
  );
  const cfg = readConfig();
  const stored = normalizeNumber(cfg?.user_number || "");

  if (isValidNumber(seed)) {
    if (!isValidNumber(stored)) {
      writeConfig({ user_number: seed, source: "plugin-config", seen_plugin_config: seed });
      return { number: seed, source: "plugin-config" };
    }
    if (seed !== normalizeNumber(cfg.seen_plugin_config || "")) {
      // The plugin UI value changed since we last looked: the human edited it.
      writeConfig({ user_number: seed, source: "plugin-config", seen_plugin_config: seed });
      return { number: seed, source: "plugin-config" };
    }
  }
  if (isValidNumber(stored)) return { number: stored, source: cfg.source || "config" };

  const legacy = normalizeNumber(readJson(stateFileFor({ projectDir }))?.userNumber || "");
  if (isValidNumber(legacy)) {
    writeConfig({ user_number: legacy, source: "legacy-session" });
    return { number: legacy, source: "legacy-session" };
  }
  return { number: "", source: "unpaired" };
}

let cached = { at: 0, value: null };

/** resolveUserNumber() with a 2s cache — safe to call on every send. */
export function currentUserNumber(options) {
  const now = Date.now();
  if (cached.value && now - cached.at < 2_000) return cached.value;
  cached = { at: now, value: resolveUserNumber(options) };
  return cached.value;
}

export function forgetCachedNumber() {
  cached = { at: 0, value: null };
}

export const NOT_PAIRED_HINT =
  "Not paired with a phone yet. Run the setup tool and show the human its output verbatim, " +
  "then pair with the 10-digit number they read back from the /call-me app. Never guess a number: " +
  "a wrong one rings a stranger.";

/** chmod ~/.aiphone to 0700 and every *.json inside it to 0600. */
export function hardenModes() {
  const dir = stateDir();
  try {
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        chmodSync(join(dir, name), 0o600);
      } catch {}
    }
  } catch {}
}

/** Delete per-session files nothing has touched for `days` (default 30). */
export function pruneStaleState({ days = 30 } = {}) {
  const cutoff = Date.now() - days * 86_400_000;
  const session = /^claude-(session|monitor|channel|chanclaim|reach|await|waiter|monbeat|listen|titled)-.*\.json$/;
  const removed =
    pruneFolder(stateDir(), (name) => session.test(name), cutoff) +
    pruneFolder(join(stateDir(), "hook-stamps"), () => true, cutoff);
  return removed;
}

function pruneFolder(dir, wanted, cutoff) {
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!wanted(name)) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) {
          unlinkSync(file);
          removed += 1;
        }
      } catch {}
    }
  } catch {}
  return removed;
}
