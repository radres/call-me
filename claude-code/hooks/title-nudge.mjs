#!/usr/bin/env node

// Only for a human who turned on "list every session" (the settings tool,
// list_sessions, off by default). After the first prompt it asks the model to name
// this session with the set_title tool, which lists it in their /call-me app so
// they can text or call it. Only the model knows what the prompt is about, so this
// hook asks it; the hook itself sends nothing and never repeats the prompt.
//
// A UserPromptSubmit hook's stdout is added to the model's context. This prints
// one line on the first prompt, and on the next ones only while the model has not
// called set_title yet, three times at most. Unpaired, or the setting is off: it
// prints nothing. Every failure path exits 0 silently.

import {
  hookSessionKey,
  isValidNumber,
  listSessions,
  noteTitleNudge,
  readTitled,
  resolveUserNumber,
  stateKey,
} from "../lib/callme-config.mjs";

const MAX_NUDGES = 3;

const NUDGE =
  "/call-me: your human asked for every session to be listed in their /call-me app. Call the " +
  "set_title tool once now, with a 3-5 word title and one sentence on what they just asked for. " +
  "Both are stored on the /call-me service and shown in their app; nothing is texted and nothing " +
  "rings. Then carry on with their request.";

main().catch(() => process.exit(0));

async function main() {
  const input = parseJson(await readStdin());
  if (!input || !listSessions()) return;
  const projectDir = typeof input.cwd === "string" ? input.cwd : undefined;
  if (!isValidNumber(resolveUserNumber({ projectDir }).number)) return;

  const key = stateKey({ sessionId: hookSessionKey(input.session_id), projectDir });
  const state = readTitled(key);
  if (state.titled || (Number(state.nudges) || 0) >= MAX_NUDGES) return;
  noteTitleNudge(key);
  process.stdout.write(`${NUDGE}\n`);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    // No stdin (hook run by hand, or a host that pipes nothing) must not hang.
    const done = setTimeout(() => resolve(data), 2_000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) {
        clearTimeout(done);
        resolve(data);
      }
    });
    process.stdin.on("end", () => {
      clearTimeout(done);
      resolve(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(done);
      resolve(data);
    });
  });
}

function parseJson(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
