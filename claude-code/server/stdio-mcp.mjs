// A small Model Context Protocol server over stdin/stdout, with no dependencies.
//
// The transport is one JSON-RPC 2.0 message per line. This plugin only offers
// tools, so four requests are enough: initialize, ping, tools/list, tools/call.
// Anything else gets the standard "method not found" error, which MCP clients
// treat as "this server does not have that feature".
//
// stdout carries protocol messages only. Diagnostics go to stderr.

import { createInterface } from "node:readline";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const PARSE_ERROR = -32700;

/**
 * Serve `tools` until stdin closes.
 *
 * @param {object} options
 * @param {{name: string, version: string}} options.serverInfo
 * @param {string} options.instructions  shown to the model when it connects
 * @param {Array<object>} options.tools  MCP tool definitions
 * @param {(name: string, args: object) => Promise<object>} options.callTool
 *   runs one tool and resolves to an MCP tool result
 */
export function serveTools({ serverInfo, instructions, tools, callTool }) {
  const names = new Set(tools.map((tool) => tool.name));

  async function answer(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion)
            ? params.protocolVersion
            : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo,
          instructions,
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools };
      case "tools/call":
        if (!names.has(params.name)) throw rpcError(INVALID_PARAMS, `Unknown tool: ${params.name}`);
        return callTool(params.name, params.arguments || {}).catch((error) =>
          toolResult(error.message, true),
        );
      default:
        throw rpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  async function handle(message) {
    // A message with no id is a notification: nothing to send back.
    if (!message || typeof message.method !== "string" || message.id === undefined) return;
    try {
      send({ jsonrpc: "2.0", id: message.id, result: await answer(message.method, message.params || {}) });
    } catch (error) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: error.code || INVALID_PARAMS, message: error.message },
      });
    }
  }

  // The client is gone: there is nobody left to answer.
  process.stdout.on("error", () => process.exit(0));

  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Invalid JSON" } });
      return;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) void handle(message);
  });
}

/** An MCP tool result holding one piece of text. */
export function toolResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function rpcError(code, message) {
  return Object.assign(new Error(message), { code });
}
