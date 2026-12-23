// Linking a conversation to a /call-me session token, two ways:
//
//   1. Adopted: the model used the callmemcp MCP tools, and a hook saw the
//      session_token in the call's arguments or result. The listener then
//      hears the same thread the agent texts in.
//   2. Registered: nothing to adopt yet, so the connector opens its own silent
//      session (POST /sessions with `to`): the conversation shows up in the
//      human's app and the Switchboard, nothing is texted or rung.

import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createSession, fastForward } from "./api.mjs";
import { adoptToken, loadSession } from "./store.mjs";
import { DISPLAY, listeningOn, pairedNumber, parseMaybeJson, t3Bridged } from "./util.mjs";

const TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/;
const CALLME_NAME_RE = /call[-_ ]?me|callmemcp/i;
// Keys that sit next to session_token in a /call-me MCP result.
const CALLME_SIBLINGS = ["from", "call_id", "delivered", "session_number", "transcript", "events", "linked"];

export function isCallmeName(...names) {
  return names.some((name) => typeof name === "string" && CALLME_NAME_RE.test(name));
}

/**
 * The session_token in an MCP call's arguments or result, whatever the
 * harness wrapped it in (objects, JSON strings, MCP content arrays). With
 * `strict`, a token only counts next to a /call-me-shaped sibling key, so an
 * unrelated MCP server's "session_token" is never adopted.
 */
export function findSessionToken(value, { strict = false } = {}, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = parseMaybeJson(value);
    if (parsed !== value) return findSessionToken(parsed, { strict }, depth + 1);
    if (strict) return null;
    let last = null;
    for (const m of value.matchAll(/"?session_token"?\s*[:=]\s*"?([A-Za-z0-9_-]{20,128})/g)) last = m[1];
    return last;
  }
  if (Array.isArray(value)) {
    let found = null;
    for (const item of value) found = findSessionToken(item, { strict }, depth + 1) || found;
    return found;
  }
  if (typeof value === "object") {
    const own = value.session_token;
    if (typeof own === "string" && TOKEN_RE.test(own)) {
      if (!strict || CALLME_SIBLINGS.some((key) => key in value)) return own;
    }
    for (const key of ["structuredContent", "structured_content", "result", "content", "textResultForLlm", "text", "args", "arguments", "Arguments", "input"]) {
      if (key in value) {
        const found = findSessionToken(value[key], { strict }, depth + 1);
        if (found) return found;
      }
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === "session_token") continue;
      if (item && (typeof item === "object" || typeof item === "string")) {
        const found = findSessionToken(item, { strict }, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

export function findSessionNumber(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return "";
  const parsed = parseMaybeJson(value);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (typeof parsed.session_token === "string" && /^\d{10}$/.test(String(parsed.from || ""))) return String(parsed.from);
    for (const item of Object.values(parsed)) {
      const found = findSessionNumber(item, depth + 1);
      if (found) return found;
    }
  } else if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = findSessionNumber(item, depth + 1);
      if (found) return found;
    }
  }
  return "";
}

/**
 * Antigravity gives PostToolUse no result, but agy writes the step's output
 * before the hook runs: <conversation>/.system_generated/steps/<idx>/output.txt,
 * next to the transcript's logs/ folder.
 */
export function antigravityStepOutput(transcriptPath, stepIdx) {
  if (!transcriptPath || !Number.isInteger(stepIdx) || stepIdx < 0) return "";
  const logs = dirname(transcriptPath);
  if (basename(logs) !== "logs") return "";
  const file = join(dirname(logs), "steps", String(stepIdx), "output.txt");
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > 1 << 20) return "";
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * Adopt the token a callmemcp tool call carried. Returns true when the
 * conversation now listens on a different thread than before.
 */
export async function adoptFromTool(harness, id, { token, sessionNumber = "" }) {
  if (!token || !TOKEN_RE.test(token)) return false;
  const rec = loadSession(harness, id);
  if (rec?.token === token) {
    if (sessionNumber && !rec.session_number) adoptToken(harness, id, { token, source: rec.token_source, sessionNumber });
    return false;
  }
  // Start past everything already in that thread: the agent saw those through
  // the tool results, so replaying them would answer old messages twice.
  let cursor = 0;
  let ignoreBefore;
  try {
    cursor = await fastForward({ token, harness });
  } catch {
    ignoreBefore = new Date(Date.now() - 2_000).toISOString();
  }
  return adoptToken(harness, id, { token, source: "mcp", cursor, sessionNumber, ignoreBefore });
}

function labelFor(harness, rec) {
  const where = basename(rec?.cwd || "") || "session";
  return `${DISPLAY[harness] || DISPLAY.shell} · ${where}`.slice(0, 80);
}

/**
 * The token this conversation listens on, registering a silent linked session
 * when it has none. Returns "" when unpaired, listening is off, under the T3
 * bridge, or the server refused.
 */
export async function ensureToken(harness, id, { register = true } = {}) {
  const rec = loadSession(harness, id);
  if (rec?.token) return rec.token;
  if (!register || !listeningOn() || t3Bridged()) return "";
  const number = pairedNumber();
  if (!number) return "";
  try {
    const out = await createSession({ label: labelFor(harness, rec), to: number, harness });
    adoptToken(harness, id, {
      token: out.session_token,
      source: "connect",
      cursor: 0,
      sessionNumber: out.session_number ? String(out.session_number) : "",
    });
    return loadSession(harness, id)?.token || out.session_token;
  } catch {
    return "";
  }
}
