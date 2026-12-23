// The three /call-me API calls the connector makes. It only ever READS events
// and opens a silent, linked session: it never texts, calls or rings anyone.
// Replies are the model's job, through the callmemcp MCP tools.

import { apiBase, clientName } from "./util.mjs";

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, { query, body, harness, timeoutMs = 15_000, signal } = {}) {
  const url = new URL(`${apiBase()}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const headers = {
    "x-callme-client": clientName(harness),
    "user-agent": clientName(harness),
  };
  if (body) headers["content-type"] = "application/json";
  // Node 18 has no AbortSignal.any: one controller fed by the timeout and the caller.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    throw new ApiError(`${method} ${path} failed: ${error.name || error.message}`, 0);
  }
  let text;
  try {
    text = await response.text();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) throw new ApiError(`${method} ${path} returned ${response.status}`, response.status);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(`${method} ${path} returned non-JSON`, response.status);
  }
}

/**
 * Long-poll this session's inbound events. `to` links the session to the
 * human's phone the first time (a silent thread, nothing sent).
 */
export async function getEvents({ token, cursor = 0, wait = 0, to = "", harness, signal }) {
  const out = await request("GET", "/sessions/events", {
    query: { session_token: token, cursor, wait: Math.max(0, Math.min(55, Math.floor(wait))), to },
    harness,
    signal,
    timeoutMs: (Math.min(55, wait) + 15) * 1_000,
  });
  return {
    events: Array.isArray(out.events) ? out.events : [],
    cursor: Number.isInteger(out.cursor) ? out.cursor : cursor,
  };
}

/** A new session already linked to the human (`to`): their phone shows a silent thread. */
export async function createSession({ label, to, harness }) {
  const out = await request("POST", "/sessions", { body: { label, to }, harness });
  if (typeof out.session_token !== "string" || !out.session_token) {
    throw new ApiError("POST /sessions returned no session_token", 0);
  }
  return out;
}

/** The newest event id of a session, without delivering anything. */
export async function fastForward({ token, harness, maxPages = 40 }) {
  let cursor = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const out = await getEvents({ token, cursor, wait: 0, harness });
    if (out.cursor <= cursor || out.events.length === 0) return cursor;
    cursor = out.cursor;
    if (out.events.length < 50) return cursor;
  }
  return cursor;
}
