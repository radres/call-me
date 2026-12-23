// One fixed, secret-free command line for the background waiter:
//
//   ~/.aiphone/bin/callme-connect wait --one-shot
//
// The hooks write that tiny shim (pointing at this plugin's bundled connector),
// so the model runs the same string in every conversation and a harness
// allowlist can match it exactly. The conversation is found from the harness
// environment or the process tree, never from an argument.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir } from "./util.mjs";

export const CLI_PATH = fileURLToPath(new URL("../bin/callme-connect.mjs", import.meta.url));

export function shimPath() {
  return join(stateDir(), "bin", "callme-connect");
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function installShim(script = CLI_PATH, node = process.execPath) {
  const path = shimPath();
  const body =
    "#!/bin/sh\n" +
    "# /call-me connector, written by the call-me plugin hooks. Safe to delete:\n" +
    "# the next session writes it again.\n" +
    `exec ${shellQuote(node)} ${shellQuote(script)} "$@"\n`;
  try {
    if (readFileSync(path, "utf8") === body) return path;
  } catch {}
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, body, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    renameSync(tmp, path);
  } catch {}
  return path;
}

/** The exact background command each harness is told to run. */
export const WAIT_ARGS = {
  antigravity: "wait --one-shot",
  copilot: "wait --one-shot",
  cursor: "wait --max-events 50",
  codex: "wait",
  shell: "wait",
};

export function binForPrompt() {
  const path = shimPath();
  return /[\s'"\\$`]/.test(path) ? `"${path}"` : path;
}

export function waitCommand(harness) {
  return `${binForPrompt()} ${WAIT_ARGS[harness] || WAIT_ARGS.shell}`;
}

/**
 * Copilot's permissionRequest hook approves ONLY this command, byte for byte:
 * the shim (by its absolute path, as `~/...` when it lives in the default
 * place, or bare on PATH) followed by `wait` or `wait --one-shot`. Anything
 * else (a redirect, a pipe, `;`, `&&`, another flag) is not approved here and
 * goes through Copilot's normal permission flow.
 */
export function isExactWaitCommand(command) {
  if (typeof command !== "string") return false;
  const text = command.replace(/[ \t]+$/, "").replace(/^[ \t]+/, "");
  if (/[\r\n]/.test(text)) return false;
  const bins = new Set([shimPath(), binForPrompt(), "callme-connect"]);
  if (stateDir() === join(process.env.HOME || "", ".aiphone")) bins.add("~/.aiphone/bin/callme-connect");
  const tails = [" wait", " wait --one-shot"];
  for (const bin of bins) for (const tail of tails) if (text === `${bin}${tail}`) return true;
  return false;
}
