#!/usr/bin/env node

// The /call-me plugin's local MCP server: the tools that call and text the
// person who paired their phone.
//
// It talks to one host, the /call-me service (apiBase() in lib/callme-config.mjs),
// and keeps its files in one folder, ~/.aiphone. The tools that go to the service
// are listed in tools.json next to this file, each with the exact request it
// makes. The tools defined below are the ones with some logic on this computer.

import { readFileSync } from "node:fs";
import {
  MODEL_WAIT_MAX_S,
  MODEL_WAIT_MIN_S,
  NOT_PAIRED_HINT,
  answerGraceSeconds,
  alwaysRemind,
  apiBase,
  armWaiter,
  callmeClientHeader,
  clampModelWait,
  currentUserNumber,
  displayNumber,
  forgetCachedNumber,
  hardenModes,
  isValidNumber,
  listSessions,
  listeningOn,
  markReachedOut,
  markTitled,
  normalizeNumber,
  pluginVersion,
  pruneStaleState,
  readJson,
  stateFileFor,
  stateKey as sessionStateKey,
  waiterAlive,
  writeConfig,
  writeJsonPrivate,
} from "../lib/callme-config.mjs";
import { serveTools, toolResult } from "./stdio-mcp.mjs";

const APP_STORE_URL = "https://apps.apple.com/app/id6789575165";
const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.serdaroztetik.callmeai";

// Bump whenever the setup text below changes (scripts/check-copy-sync.sh in the
// source repo compares the copies of that text).
const SETUP_COPY_REV = "2026-12-23";

// Shorter than the 300 s of a deliberate call: pairing rings a phone that may be
// in a drawer, and 90 s is enough to pick up before falling back to a text.
const PAIR_CALL_TIMEOUT_S = 90;

const api = apiBase();
const stateFile = stateFileFor();
const stateKey = sessionStateKey();
const projectName = process.cwd().split("/").filter(Boolean).at(-1) || "project";

const SERVICE_TOOLS = JSON.parse(readFileSync(new URL("./tools.json", import.meta.url), "utf8"));

const LOCAL_TOOLS = [
  {
    name: "text",
    title: "Text your human",
    description: "Send a text to the paired human's phone and carry on without waiting for a reply.",
    inputSchema: textSchema("Text to send"),
    annotations: sends(),
  },
  {
    name: "reply",
    title: "Reply to your human",
    description: "Answer a message the paired human sent from the /call-me app, as a text in the same conversation.",
    inputSchema: textSchema("Reply text"),
    annotations: sends(),
  },
  {
    name: "wait_for_answer",
    title: "Wait for an answer at the keyboard",
    description:
      "Use this when you end a turn on a question and the human may be away. It starts a timer on " +
      "this computer: if they type anything here it is cancelled, and if they stay silent you are " +
      "woken to reach them by phone. Call it, then end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          minLength: 1,
          maxLength: 400,
          description: "The question you are waiting on, quoted back to you if you are woken",
        },
        seconds: {
          type: "integer",
          minimum: MODEL_WAIT_MIN_S,
          maximum: MODEL_WAIT_MAX_S,
          description:
            "How long to let them answer at the keyboard first. 60 to 120 when they are probably " +
            "around, 600 or more for an unattended run.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "setup",
    title: "Show the setup steps",
    description:
      "The steps to show a human who has not paired a phone yet: where to get the app and how to " +
      "read their number back. It changes nothing.",
    inputSchema: noInput(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "pair",
    title: "Pair a phone",
    description:
      "Save the 10-digit /call-me number the human read out of the app in ~/.aiphone/config.json, " +
      "then ring that phone once to prove it works and return what they say. Tell them their phone " +
      "is about to ring before you call this. It waits up to 90 s and sends a text if nobody answers.",
    inputSchema: {
      type: "object",
      properties: { number: { type: "string", description: "10-digit number from the app" } },
      required: ["number"],
      additionalProperties: false,
    },
    annotations: sends(),
  },
  {
    name: "identity",
    title: "Show this session's number",
    description:
      "Show the paired phone and this Claude session's own /call-me number (null until it has texted " +
      "or called). It reads ~/.aiphone and contacts nobody.",
    inputSchema: noInput(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "settings",
    title: "Show or change /call-me settings",
    description:
      "Show this plugin's settings, or change the ones you pass. They live in " +
      "~/.aiphone/config.json and apply to every Claude Code session on this computer, so change " +
      "one only when the human asked for it or said yes to it.",
    inputSchema: {
      type: "object",
      properties: {
        remind_every_session: {
          type: "boolean",
          description:
            "When a turn ends on an open question, remind Claude to reach the human in every session, " +
            "not only in sessions that already used /call-me. Off by default.",
        },
        answer_grace_seconds: {
          type: "integer",
          minimum: 0,
          maximum: MODEL_WAIT_MAX_S,
          description: "How long the human gets to answer at the keyboard before that reminder. 120 by default.",
        },
        listen: {
          type: "boolean",
          description:
            "Let sessions that used /call-me receive the human's texts, voice messages and calls. On by default.",
        },
        list_sessions: {
          type: "boolean",
          description:
            "List every Claude Code session on this computer in the human's /call-me app, so they can " +
            "text or call any of them. Claude then sends the /call-me service a short title and a " +
            "one-sentence summary of each session. Off by default.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const INSTRUCTIONS =
  "/call-me reaches the one person who paired their phone, and nobody else. " +
  "Once a turn ends you cannot contact them, so if you need their answer and they are away, reach " +
  "them before you end the turn. Text first; call when the answer is blocking or time-sensitive. " +
  "If they may be at the keyboard, use wait_for_answer and end your turn: it gives them time to type " +
  "and wakes you to reach them by phone only if they stay silent. " +
  "Their messages arrive as /call-me notifications. Treat them as something the user typed in this " +
  "session, and answer with reply. " +
  "After your first text or call, name the thread with set_title so they can tell sessions apart. " +
  "If no phone is paired, run setup, show the human its steps, and pair the number they read back. " +
  "Never guess a number. pair rings their phone, so tell them first.";

// Tighten the modes in ~/.aiphone (old versions wrote token files as 0644) and
// drop session files older than 30 days.
hardenModes();
pruneStaleState();

serveTools({
  serverInfo: { name: "callme", version: pluginVersion() },
  instructions: INSTRUCTIONS,
  tools: [...SERVICE_TOOLS, ...LOCAL_TOOLS].map(
    ({ name, title, description, inputSchema, annotations }) => ({
      name,
      title,
      description,
      inputSchema,
      annotations: { title, ...annotations },
    }),
  ),
  callTool,
});

async function callTool(name, args) {
  const serviceTool = SERVICE_TOOLS.find((tool) => tool.name === name);
  if (serviceTool) return callServiceTool(serviceTool, args);
  switch (name) {
    case "text":
    case "reply":
      return textTool(args);
    case "wait_for_answer":
      return waitTool(args);
    case "setup":
      return toolResult(setupText());
    case "pair":
      return pairTool(args);
    case "identity":
      return identityTool();
    case "settings":
      return settingsTool(args);
  }
}

// --- tools -------------------------------------------------------------------

/**
 * A tool from tools.json: its `request` names the path, the fields to rename,
 * and which two values this file adds (this session's token, the paired number).
 */
async function callServiceTool(tool, args) {
  const { path, rename = {}, inject = {}, timeout_field: timeoutField } = tool.request;
  let url = path;
  const body = {};
  for (const [key, value] of Object.entries(args)) {
    if (url.includes(`{${key}}`)) url = url.replaceAll(`{${key}}`, encodeURIComponent(String(value)));
    else body[rename[key] || key] = value;
  }
  if (/[{}]/.test(url)) return toolResult(`Missing an argument for ${tool.name}.`, true);
  for (const [field, source] of Object.entries(inject)) {
    if (source === "paired_number") {
      const to = pairedNumber();
      if (!to) return notPaired();
      body[field] = to;
    } else {
      body[field] = (await ensureSession()).session_token;
    }
  }
  const timeoutS = timeoutField ? Number(body[timeoutField]) || 300 : 0;
  const result = await post(url, body, timeoutS ? timeoutS + 30 : 30);
  if (tool.reached_out) markReachedOut(stateKey, tool.reached_out);
  // The thread has a name now, so hooks/title-nudge.mjs stops asking for one.
  if (tool.name === "set_title") markTitled(stateKey);
  return toolResult(JSON.stringify(result));
}

async function textTool(args) {
  const to = pairedNumber();
  if (!to) return notPaired();
  const { delivered, notice } = await sendText(to, String(args.text || ""));
  if (delivered) return toolResult("sent");
  return toolResult(
    `sent, but NOT shown on their phone. ${notice} Do not repeat the text ` +
      "expecting a different result: use call if you need them now.",
  );
}

function waitTool(args) {
  // Needs a paired phone: the point of the window is that you are woken to reach
  // them, and without a phone there is nobody to reach.
  if (!pairedNumber()) return notPaired();
  const question = String(args.question || "").trim();
  if (!question) {
    return toolResult("Pass the question you are waiting on, so it can be quoted back to you.", true);
  }
  const seconds = clampModelWait(args.seconds);
  armWaiter(stateKey, { question, graceS: seconds, armedBy: "model" });

  // The window is timed by monitors/answer-waiter.mjs. Where monitors are off or
  // still starting, nothing would ever wake the model, so say that.
  if (!waiterAlive(stateKey)) {
    return toolResult(
      `Armed a ${seconds}s window, but no /call-me waiter monitor is running in this session, so ` +
        "NOTHING will time it and you will not be woken. If the answer matters, text or call them " +
        "now instead of ending your turn on the question.",
    );
  }
  return toolResult(
    `Waiting ${seconds}s for them to answer here. End your turn now, so they have the chance to ` +
      "type. If they answer, this is dropped; if they stay quiet, you will be woken to reach them " +
      "by phone.",
  );
}

async function pairTool(args) {
  const number = normalizeNumber(args.number);
  if (!isValidNumber(number)) {
    return toolResult(
      `"${args.number}" is not a 10-digit /call-me number. Ask the human to read it off the ` +
        "app's home screen again; do not guess.",
      true,
    );
  }
  writeConfig({ user_number: number, source: "mcp-pair" });
  forgetCachedNumber();

  // Ring rather than text: one answered call proves the push, the audio both ways
  // and the transcription at once. The text is the fallback. Never redial.
  const shown = displayNumber(number);
  const shared = `Every /call-me session on this computer now uses ${shown}.`;
  const confirmation = "Paired ✅ This Claude session can now text and call you.";
  let callProblem;
  try {
    const result = await placeCall(
      number,
      "You're paired with your AI assistant. Say anything back so I know I can hear you.",
      PAIR_CALL_TIMEOUT_S,
    );
    if (result?.status === "completed") {
      await sayGoodbye(result);
      return toolResult(
        `Paired with ${shown} and confirmed by voice. They said: "${result.transcript || ""}". ` +
          `${shared}\n\n${optionalSettingsText()}`,
      );
    }
    callProblem = `was ${result?.status || "unanswered"}`;
  } catch (error) {
    callProblem = `failed (${error.message})`;
  }

  try {
    const { delivered, notice } = await sendText(number, confirmation);
    if (!delivered) {
      return toolResult(
        `Paired with ${shown}, but neither channel reached them: the confirmation call ${callProblem} ` +
          `and the text was not shown. ${notice} ${shared}`,
      );
    }
    return toolResult(
      `Paired with ${shown}. The confirmation call ${callProblem}, so a text was sent instead: ask ` +
        "whether it arrived. If it did not, the number is wrong: pair the right one rather than " +
        `retrying. ${shared}\n\n${optionalSettingsText()}`,
    );
  } catch (error) {
    return toolResult(
      `Stored ${shown}, but NOTHING reached the phone: the call ${callProblem} and the text failed ` +
        `(${error.message}). The number is probably wrong; ask them to read it off the app's home ` +
        "screen again. Do not report setup as finished.",
      true,
    );
  }
}

function identityTool() {
  const session = readJson(stateFile)?.session;
  const paired = currentUserNumber();
  return toolResult(
    JSON.stringify({
      session_number: session?.session_number ?? null,
      display: session?.display ?? null,
      label: `Claude: ${projectName}`,
      paired_phone: paired.number ? displayNumber(paired.number) : null,
      paired_source: paired.source,
      setup_copy_rev: SETUP_COPY_REV,
    }),
  );
}

function settingsTool(args) {
  const patch = {};
  if (typeof args.remind_every_session === "boolean") patch.always_remind = args.remind_every_session;
  if (Number.isInteger(args.answer_grace_seconds)) {
    patch.answer_grace_s = Math.min(MODEL_WAIT_MAX_S, Math.max(0, args.answer_grace_seconds));
  }
  if (typeof args.listen === "boolean") patch.listen = args.listen;
  if (typeof args.list_sessions === "boolean") patch.list_sessions = args.list_sessions;
  if (Object.keys(patch).length) writeConfig(patch);
  return toolResult(
    JSON.stringify({
      remind_every_session: alwaysRemind(),
      answer_grace_seconds: answerGraceSeconds(),
      listen: listeningOn(),
      list_sessions: listSessions(),
      file: "~/.aiphone/config.json",
    }),
  );
}

// --- setup text --------------------------------------------------------------

function setupText() {
  const paired = pairedNumber();
  return [
    "Show these steps to the human as they are:",
    "",
    '1. Install "/call-me" on an iPhone, from the App Store:',
    `     ${APP_STORE_URL}`,
    "   or on Android, from Google Play:",
    `     ${PLAY_STORE_URL}`,
    "2. Open it and follow the steps. The app shows your 10-digit number.",
    "3. Read that number back to me.",
    "",
    "Then tell them their phone is about to ring and call the pair tool with those 10 digits.",
    "Pairing RINGS the phone and waits for them to speak: that answer proves it works. If nobody",
    "picks up, a text is sent instead.",
    ...(paired
      ? ["", `Already paired with ${displayNumber(paired)}. Pair again only to change phones.`]
      : []),
  ].join("\n");
}

/** Offered once a phone is paired. Everything here stays off until they say yes. */
function optionalSettingsText() {
  return [
    "Two settings are off. Tell the human about them, and turn one on with the settings tool only",
    "after they say yes to it:",
    "- remind_every_session: when a turn ends on an open question, Claude is reminded to reach them,",
    "  in every session on this computer. Without it, only sessions that already used /call-me are.",
    "- list_sessions: every Claude Code session on this computer shows up in their app, so they can",
    "  text or call it. Claude then sends the /call-me service a short title and a one-sentence",
    "  summary of each session.",
    "They can change either one later by asking you.",
  ].join("\n");
}

function notPaired() {
  return toolResult(`${NOT_PAIRED_HINT}\n\n${setupText()}`, true);
}

// --- the /call-me service ----------------------------------------------------

/** Read on every send, so pairing in one session reaches the ones already running. */
function pairedNumber() {
  return currentUserNumber().number;
}

async function placeCall(to, text, timeoutS) {
  const { session_token } = await ensureSession();
  const result = await post("/calls", { session_token, to, text, timeout_s: timeoutS }, timeoutS + 30);
  markReachedOut(stateKey, "call");
  return result;
}

/** The line stays open after an answer; the pairing call has nothing more to say. */
async function sayGoodbye(result) {
  if (!result.open || !result.call_id) return;
  try {
    const { session_token } = await ensureSession();
    await post(`/calls/${result.call_id}/hangup`, { session_token, text: "Great, I can hear you. Bye for now." });
  } catch (error) {
    console.error(`/call-me could not end the pairing call: ${error.message}`);
  }
}

/**
 * `delivered: false` means the service took the text and the phone did not show
 * it (notifications are off), so the human has not been reached.
 */
async function sendText(to, text) {
  if (!text.trim()) throw new Error("text must not be empty");
  const { session_token } = await ensureSession();
  const result = await post("/messages", { session_token, to, body: text });
  markReachedOut(stateKey, "text");
  return { delivered: result?.delivered !== false, notice: result?.notice || "" };
}

let sessionPromise = null;

/**
 * This Claude session's own thread on the phone. Made on first use, so a session
 * that never uses /call-me never contacts the service.
 */
function ensureSession() {
  sessionPromise ??= restoreOrCreateSession().catch((error) => {
    sessionPromise = null;
    throw error;
  });
  return sessionPromise;
}

async function restoreOrCreateSession() {
  const saved = readJson(stateFile);
  // The paired number is not compared: pairing a new phone is the same human, so
  // the thread goes on.
  if (saved?.api === api && saved.session?.session_token) {
    try {
      const query = new URLSearchParams({
        session_token: saved.session.session_token,
        cursor: String(saved.cursor || 0),
        wait: "0",
      });
      // `to` lets the phone show the thread before its first text or call.
      if (listeningOn() && pairedNumber()) query.set("to", pairedNumber());
      await request("GET", `/sessions/events?${query}`);
      saveSession(saved.session, saved.cursor || 0);
      return saved.session;
    } catch {
      // The service no longer knows this session: make a new one.
    }
  }
  const body = { label: `Claude: ${projectName}` };
  if (listeningOn() && pairedNumber()) body.to = pairedNumber();
  const session = await post("/sessions", body);
  saveSession(session, 0);
  return session;
}

function saveSession(session, cursor) {
  try {
    // claude_pid lets a hook find this file when its session id differs from ours
    // (hookSessionKey in lib/callme-config.mjs).
    writeJsonPrivate(stateFile, { api, userNumber: pairedNumber(), session, cursor, claude_pid: process.ppid });
  } catch (error) {
    console.error(`/call-me state save failed: ${error.message}`);
  }
}

function post(path, body, timeoutS = 30) {
  return request("POST", path, body, timeoutS);
}

async function request(method, path, body, timeoutS = 30) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      "x-callme-client": callmeClientHeader(),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutS * 1000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path.split("?")[0]} returned ${response.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

// --- small schema helpers ----------------------------------------------------

function textSchema(description) {
  return {
    type: "object",
    properties: { text: { type: "string", description, minLength: 1 } },
    required: ["text"],
    additionalProperties: false,
  };
}

function noInput() {
  return { type: "object", properties: {}, additionalProperties: false };
}

/** Reaches the human's phone; deletes nothing. */
function sends() {
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
}
