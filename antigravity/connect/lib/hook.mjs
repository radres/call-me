// `callme-connect hook --harness <h> --event <e>`: one dispatcher for every
// harness's hook events. Reads the harness's own stdin JSON, answers with the
// harness's own stdout JSON, and is quiet (`{}`) whenever it has nothing to say.
//
// What each event does:
//   SessionStart               record the conversation (cwd, harness pids),
//                              write the wait shim, tell the model how phone
//                              messages arrive (only when paired)
//   UserPromptSubmit & co.     reset the Stop loop guard; link the conversation
//                              (a silent session) once the human has prompted;
//                              Codex: make sure the app-server daemon runs
//   PostToolUse / afterMCP...  adopt the session_token a callmemcp call carried,
//   preMcpToolCall             so the listener hears the thread the agent texts in
//   PreInvocation (agy)        deliver phone messages that arrived mid-turn
//   permissionRequest (gh)     approve exactly the wait command, nothing else
//   Stop / agentStop           the short stop-catch (see wait.mjs)
//   SessionEnd                 stop the conversation's background listener

import { getEvents } from "./api.mjs";
import { humanEvents, wakeText } from "./events.mjs";
import { STOP_WAIT_S, contextOutput, parseInput } from "./harness.mjs";
import {
  adoptFromTool,
  antigravityStepOutput,
  ensureToken,
  findSessionNumber,
  findSessionToken,
  isCallmeName,
} from "./link.mjs";
import { installShim, isExactWaitCommand, waitCommand } from "./shim.mjs";
import {
  claimEvents,
  cursorFor,
  loadSession,
  stopListener,
  touchFromHook,
  updateSession,
} from "./store.mjs";
import { maybeSpawnCodexDaemon, codexSocket } from "./codex.mjs";
import { stopCatch } from "./wait.mjs";
import { listeningOn, numberFromEnv, pairedNumber, t3Bridged } from "./util.mjs";

export function normalizeEvent(event) {
  return String(event || "").toLowerCase().replace(/[^a-z]/g, "");
}

export async function runHook(harness, event, raw, opts = {}) {
  const ev = normalizeEvent(event || parseInput(harness, raw).event);
  const p = parseInput(harness, raw);
  if (ev === "permissionrequest") return permission(p);
  if (!p.conversationId) return {};
  switch (ev) {
    case "sessionstart":
      return sessionStart(harness, p);
    case "userpromptsubmit":
    case "userpromptsubmitted":
    case "beforesubmitprompt":
      return promptSubmitted(harness, p);
    case "posttooluse":
    case "aftermcpexecution":
      return afterTool(harness, p);
    case "premcptoolcall":
    case "pretooluse":
      return beforeTool(harness, p);
    case "preinvocation":
      return preInvocation(harness, p);
    case "stop":
    case "agentstop":
      return stopCatch(harness, raw, { waitS: opts.waitS ?? STOP_WAIT_S[harness] ?? 0 });
    case "sessionend":
      stopListener(harness, p.conversationId);
      return {};
    default:
      return {};
  }
}

/** What the model is told once per conversation. Empty when unpaired: onboarding is the skill's job. */
export function guidance(harness) {
  const base =
    "/call-me is paired: when your human texts or sends a voice note to this conversation from the /call-me phone app, " +
    'it reaches you as a line starting with "/call-me message" or "/call-me voice-message". Treat it as new user input ' +
    "and answer with the callmemcp text tool, passing the session_token the line carries, so your answer lands in the same phone thread.";
  if (t3Bridged()) {
    return `${base} This conversation runs in T3 Code, whose /call-me bridge delivers phone messages as new turns: do not start a listener command.`;
  }
  const cmd = waitCommand(harness);
  switch (harness) {
    case "antigravity":
      return (
        `${base} To stay reachable while you are idle, keep this exact command running in the background ` +
        `(run_command, do not wait for it): ${cmd} . It prints nothing until a phone message arrives, then exits. ` +
        "When it finishes, act on what it printed, then start it again the same way. Never run two at once."
      );
    case "cursor":
      return (
        `${base} To stay reachable while you are idle, run this exact command as a background Shell command with ` +
        `notify_on_output: ${cmd} . It prints one line per phone message and nothing else; when it exits, start it again the same way.`
      );
    case "copilot":
      return (
        `${base} To stay reachable while you are idle, run this exact command with the bash tool in async mode ` +
        `(the plugin approves exactly this command): ${cmd} . It prints nothing until a phone message arrives; ` +
        "whenever it finishes and you have acted on what it printed, run it again the same way."
      );
    case "codex":
      return codexSocket()
        ? `${base} The /call-me connector delivers phone messages to this thread as new turns, also while it is idle.`
        : base;
    default:
      return base;
  }
}

function sessionStart(harness, p) {
  touchFromHook(harness, p, harness === "codex" ? { thread_id: p.conversationId } : {});
  installShim();
  if (!listeningOn() || !pairedNumber()) return {};
  // A resumed Codex thread that was linked before listens again at once.
  if (harness === "codex" && loadSession(harness, p.conversationId)?.token) maybeSpawnCodexDaemon(p.conversationId);
  return contextOutput(harness, guidance(harness), harness === "codex" ? "SessionStart" : undefined);
}

async function promptSubmitted(harness, p) {
  touchFromHook(harness, p, { continues: 0, prompted_at: new Date().toISOString() });
  if (!listeningOn() || !pairedNumber() || t3Bridged()) return {};
  // The conversation goes on the human's phone after the first prompt, not at
  // startup: nothing is sent, and the prompt itself never leaves this machine.
  await ensureToken(harness, p.conversationId);
  if (harness === "codex") maybeSpawnCodexDaemon(p.conversationId);
  return {};
}

function toolLooksCallme(harness, p) {
  if (isCallmeName(p.toolName, p.serverName)) return true;
  if (harness === "antigravity" && p.toolArgs && typeof p.toolArgs === "object") {
    const a = p.toolArgs;
    return isCallmeName(a.ServerName, a.serverName, a.server_name, a.server, a.McpServerName, a.mcpServerName);
  }
  return false;
}

async function afterTool(harness, p) {
  touchFromHook(harness, p);
  const named = toolLooksCallme(harness, p);
  let result = p.toolResult;
  if (harness === "antigravity" && result === undefined) result = antigravityStepOutput(p.transcriptPath, p.stepIdx);
  const token =
    findSessionToken(result, { strict: !named }) || (named ? findSessionToken(p.toolArgs, { strict: false }) : null);
  if (!token) return {};
  const sessionNumber = findSessionNumber(result);
  await adoptFromTool(harness, p.conversationId, { token, sessionNumber });
  if (harness === "codex") maybeSpawnCodexDaemon(p.conversationId);
  return {};
}

async function beforeTool(harness, p) {
  touchFromHook(harness, p);
  if (!toolLooksCallme(harness, p)) return {};
  updateSession(harness, p.conversationId, (rec) => {
    rec.reached_at = new Date().toISOString();
  });
  const token = findSessionToken(p.toolArgs, { strict: false });
  if (token) await adoptFromTool(harness, p.conversationId, { token });
  return {};
}

/** Antigravity: phone messages that arrived mid-turn reach the model before its next step. */
async function preInvocation(harness, p) {
  const id = p.conversationId;
  if (t3Bridged() || !listeningOn()) return {};
  const number = pairedNumber();
  const rec = loadSession(harness, id);
  if (!number || !rec?.token) return {};
  const every = numberFromEnv("CALLME_INLINE_POLL_S", 15) * 1_000;
  const last = Date.parse(rec.inline_poll_at || "") || 0;
  if (Date.now() - last < every) return {};
  updateSession(harness, id, (r) => {
    r.inline_poll_at = new Date().toISOString();
  });
  const token = rec.token;
  let res;
  try {
    res = await getEvents({ token, cursor: cursorFor(rec, token), wait: 0, to: number, harness });
  } catch {
    return {};
  }
  let text = "";
  claimEvents(harness, id, token, res.events, res.cursor, (events) => {
    const human = humanEvents(events, number);
    if (human.length) text = wakeText(human, token);
  });
  return text ? contextOutput(harness, text, "PreInvocation") : {};
}

/** Copilot: approve the exact wait command, and only it. Anything else falls through. */
function permission(p) {
  return isExactWaitCommand(p.command) ? { behavior: "allow" } : {};
}
