#!/usr/bin/env node

// The inbox monitor. It hands Claude the texts, voice messages and live calls the
// paired human sends from the /call-me app, also while Claude is working. (The
// idle listener, listener/listen.mjs, covers the time between turns.)
//
// It runs in every session but does nothing until this session has a /call-me
// thread, which happens when Claude first texts, calls or names it. It reads only
// THIS session's thread file (by CLAUDE_CODE_SESSION_ID, or by the claude pid for
// Remote Control sessions, like the hooks), never creates one, and only ever
// reads from the service. It delivers only what the paired human sent.

import { join } from "node:path";
import {
  apiBase,
  beatMonitor,
  callmeClientHeader,
  clearWaiter,
  currentUserNumber,
  forgetCachedNumber,
  hookSessionKey,
  inboundCursorPath,
  isValidNumber,
  listeningOn,
  readJson,
  stateDir,
  writeJsonPrivate,
} from "../lib/callme-config.mjs";
import { isFromPairedUser, notificationText } from "../lib/inbound-events.mjs";

const HUMAN_SENT = new Set(["message", "voicemail"]);
const CLIENT = callmeClientHeader("monitor");

const api = apiBase();
const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
// Set once this session's own thread file is found (ownSession()): the key the
// MCP server wrote it under, which the hooks resolve to as well.
let stateKey = "";
// Shared with the idle listener, so whichever
// transport takes over resumes at the same place in the thread.
let cursorFile = "";

// The paired number lives in ~/.aiphone/config.json (see lib/callme-config.mjs).
// Re-read it every poll: pairing from another terminal, or a re-pair to a new
// phone, must reach this already-running monitor without a restart.
function pairedNumber() {
  return currentUserNumber({ projectDir }).number;
}

// An unpaired install must NOT crash the monitor — it waits until the human
// pairs, then starts delivering.
async function waitUntilPaired() {
  let announced = false;
  for (;;) {
    if (stopping) process.exit(0);
    forgetCachedNumber();
    const number = pairedNumber();
    if (isValidNumber(number)) return number;
    if (!announced) {
      console.error("/call-me monitor idle: no phone paired yet (pair with the /call-me pair tool).");
      announced = true;
    }
    await delay(5_000);
  }
}

let stopping = false;
process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

if (!listeningOn()) {
  // Turned off by the human (CALLME_NO_LISTEN=1, "listen": false): idle until the
  // session ends, so the harness does not restart it in a loop.
  // A bare never-settling promise would let Node exit (no timers left); a timer
  // keeps it up, and the harness's SIGTERM ends it.
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  await new Promise(() => setInterval(() => {}, 3_600_000));
}
await waitUntilPaired();
let session = await ownSession();
// Tells the idle listener (listener/listen.mjs) that this monitor is delivering,
// so the two never both put a message in front of the model. On a timer, not per
// poll: most of this process's life is spent inside a 50 s long poll.
beatMonitor(stateKey);
setInterval(() => beatMonitor(stateKey), 10_000).unref();
let cursor = restoreCursor(session.session_token);

while (!stopping) {
  try {
    forgetCachedNumber();
    // The idle listener saves the same cursor file when it delivers. If it did
    // while this monitor was stalled (the Mac slept, so this heartbeat went
    // stale), start after what it delivered instead of handing it over again.
    cursor = Math.max(cursor, restoreCursor(session.session_token));
    const query = new URLSearchParams({
      session_token: session.session_token,
      cursor: String(cursor),
      wait: "50",
    });
    const response = await getJson(`/sessions/events?${query}`, 60_000);
    // Read it again: a poll that was in flight across the stall still returns
    // what the listener delivered meanwhile. Skip that, and never save a cursor
    // lower than the one in the file.
    const delivered = restoreCursor(session.session_token);
    cursor = Math.max(response.cursor, delivered);

    for (const event of response.events) {
      if (Number.isInteger(event.id) && event.id <= delivered) continue;
      // Only what the human sent (texts, voice messages, live calls). A missed or
      // declined call is this agent's own call coming back; the call tool already
      // reported it, and a notification for it invites a ring-again loop.
      if (!HUMAN_SENT.has(event.type) || !isFromPairedUser(event, pairedNumber())) continue;
      // Answering from the phone IS answering. Disarm the Stop hook's waiter so
      // it cannot later wake the model to say "they never answered".
      clearWaiter(stateKey);
      // Claude monitors deliver each stdout line as an inbound notification.
      // Keep the entire instruction on one line; diagnostics belong on stderr.
      process.stdout.write(`${notificationText(event)}\n`);
    }
    saveCursor();
  } catch (error) {
    console.error(`/call-me monitor poll failed: ${error.message}`);
    // A 401 means this thread's session is gone; the MCP server writes a new
    // file the next time the session texts, calls or names its thread.
    await delay(error.status === 401 || error.status === 404 ? 30_000 : 2_000);
    session = await ownSession();
    cursor = restoreCursor(session.session_token);
  }
}

/**
 * This Claude session's own thread, once it has one. Reads files only: no
 * network until the session has registered, and it never creates a session, so
 * an unused Claude gets no thread on the phone.
 */
async function ownSession() {
  for (;;) {
    if (stopping) process.exit(0);
    const key = hookSessionKey(process.env.CLAUDE_CODE_SESSION_ID);
    if (key) {
      const saved = readJson(join(stateDir(), `claude-session-${key}.json`));
      if (saved?.api === api && saved.session?.session_token) {
        stateKey = key;
        cursorFile = inboundCursorPath(key);
        return saved.session;
      }
    }
    await delay(2_000);
  }
}

function restoreCursor(sessionToken) {
  const saved = readJson(cursorFile);
  // First run or a newly-created AI session starts at the beginning.
  if (saved?.sessionToken === sessionToken && Number.isInteger(saved.cursor)) {
    return saved.cursor;
  }
  return 0;
}

function saveCursor() {
  try {
    writeJsonPrivate(cursorFile, { sessionToken: session.session_token, cursor });
  } catch (error) {
    console.error(`/call-me monitor state save failed: ${error.message}`);
  }
}

async function getJson(path, timeoutMs) {
  const response = await fetch(`${api}${path}`, {
    // Same harness name as the MCP server and the listener (callmeClientHeader).
    headers: { "x-callme-client": CLIENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`GET ${path.split("?")[0]} returned ${response.status}: ${text}`);
    error.status = response.status;
    throw error;
  }
  return text ? JSON.parse(text) : {};
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
