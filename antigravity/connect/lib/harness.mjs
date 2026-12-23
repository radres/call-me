// Each harness's hook contract, normalized. Field names are the harnesses'
// own (verified against their docs, 2026-12):
//
//   codex        snake_case: session_id, cwd, transcript_path, hook_event_name,
//                tool_name (mcp__<server>__<tool>), tool_input, tool_response,
//                stop_hook_active. Context: hookSpecificOutput.additionalContext.
//   antigravity  camelCase: conversationId, workspacePaths, cwd, transcriptPath,
//                hookEventName, toolCall{name,args}, stepIdx, terminationReason,
//                continuationActive. Context: injectSteps[].systemMessage.
//                Stop continues with {"decision":"continue","reason"}.
//   cursor       snake_case: conversation_id, session_id, workspace_roots,
//                transcript_path, tool_name, tool_input, tool_output,
//                mcp_server_name, result_json, status, loop_count.
//                Context: additional_context. Stop: {"followup_message"}.
//   copilot      camelCase: sessionId, cwd, transcriptPath, toolName, toolArgs
//                (a JSON string or object), toolResult{resultType,
//                textResultForLlm}, toolInput, stop_hook_active.
//                Context: additionalContext. agentStop: {"decision":"block"}.

import { parseMaybeJson } from "./util.mjs";

export function parseInput(harness, raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  switch (harness) {
    case "codex":
      return {
        conversationId: str(input.session_id),
        cwd: str(input.cwd),
        workspaces: [],
        transcriptPath: str(input.transcript_path),
        event: str(input.hook_event_name),
        source: str(input.source),
        toolName: str(input.tool_name),
        toolArgs: input.tool_input,
        toolResult: input.tool_response,
        continued: Boolean(input.stop_hook_active),
        aborted: false,
      };
    case "antigravity": {
      const workspaces = Array.isArray(input.workspacePaths) ? input.workspacePaths.filter(isStr) : [];
      const reason = str(input.terminationReason);
      return {
        conversationId: str(input.conversationId),
        cwd: str(input.cwd) || workspaces[0] || "",
        workspaces,
        transcriptPath: str(input.transcriptPath),
        event: str(input.hookEventName),
        toolName: str(input.toolCall?.name),
        toolArgs: input.toolCall?.args,
        toolResult: undefined,
        stepIdx: Number.isInteger(input.stepIdx) ? input.stepIdx : -1,
        continued: Boolean(input.continuationActive),
        aborted: ["USER_CANCELED", "ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"].includes(reason),
        lastUserInput: str(input.lastUserInput),
      };
    }
    case "cursor": {
      const workspaces = Array.isArray(input.workspace_roots) ? input.workspace_roots.filter(isStr) : [];
      const status = str(input.status);
      return {
        conversationId: str(input.conversation_id) || str(input.session_id),
        cwd: str(input.cwd) || workspaces[0] || str(process.env.CURSOR_PROJECT_DIR),
        workspaces,
        transcriptPath: str(input.transcript_path),
        event: str(input.hook_event_name),
        toolName: str(input.tool_name),
        serverName: str(input.mcp_server_name),
        toolArgs: parseMaybeJson(input.tool_input),
        toolResult: input.result_json ?? input.tool_output,
        loopCount: Number.isInteger(input.loop_count) ? input.loop_count : 0,
        continued: (Number(input.loop_count) || 0) > 0,
        aborted: status === "aborted" || status === "error",
      };
    }
    case "copilot": {
      const args = parseMaybeJson(input.toolArgs ?? input.tool_input ?? input.toolInput ?? input.arguments);
      const stopReason = str(input.stopReason || input.stop_reason);
      return {
        conversationId: str(input.sessionId) || str(input.session_id),
        cwd: str(input.cwd),
        workspaces: [],
        transcriptPath: str(input.transcriptPath || input.transcript_path),
        event: str(input.hookEventName || input.hook_event_name),
        toolName: str(input.toolName || input.tool_name),
        serverName: str(input.serverName || input.server_name || input.mcpServerName),
        toolArgs: args,
        toolResult: input.toolResult ?? input.tool_response,
        command: commandOf(args),
        continued: Boolean(input.stop_hook_active ?? input.stopHookActive),
        aborted: ["abort", "aborted", "error", "user_exit", "cancelled", "canceled"].includes(stopReason),
      };
    }
    default:
      return {
        conversationId: str(input.session_id || input.conversationId || input.conversation_id || input.sessionId),
        cwd: str(input.cwd),
        workspaces: [],
        event: str(input.hook_event_name || input.hookEventName),
        continued: false,
        aborted: false,
      };
  }
}

function commandOf(args) {
  if (!args || typeof args !== "object") return typeof args === "string" ? args : "";
  return str(args.command ?? args.cmd ?? args.CommandLine ?? "");
}

function str(value) {
  return typeof value === "string" ? value : "";
}

function isStr(value) {
  return typeof value === "string" && value.length > 0;
}

/** Wake output for a Stop/agentStop hook: the phone message becomes the next turn. */
export function continueOutput(harness, text) {
  switch (harness) {
    case "antigravity":
      return { decision: "continue", reason: text };
    case "cursor":
      return { followup_message: text };
    case "codex":
    case "copilot":
    default:
      return { decision: "block", reason: text };
  }
}

/** Model-facing context from a SessionStart (or PreInvocation for Antigravity). */
export function contextOutput(harness, text, event = "SessionStart") {
  switch (harness) {
    case "codex":
      return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
    case "antigravity":
      return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
    case "cursor":
      return { additional_context: text };
    case "copilot":
    default:
      return { additionalContext: text };
  }
}

/** How many Stop continuations in a row before the catch stands down. */
export const MAX_CONTINUES = { antigravity: 10, cursor: 8, copilot: 8, codex: 8 };

/** Default Stop catch per harness (seconds); hooks.json may pass --wait. */
export const STOP_WAIT_S = { antigravity: 55, cursor: 55, copilot: 5, codex: 0 };
