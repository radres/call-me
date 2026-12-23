// Shared plumbing for callme-connect: where state lives, who the paired human
// is, and small fs/process helpers. Zero dependencies, Node 18+.
//
// The paired number has ONE home, ~/.aiphone/config.json (`user_number`), the
// same file the Claude Code plugin, the `callme` CLI and the T3 bridge read.

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VERSION = "1.0.0";
export const DEFAULT_API = "https://callmemcp.com/aiphone";
export const HARNESSES = ["codex", "antigravity", "cursor", "copilot"];

export const DISPLAY = {
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  copilot: "Copilot CLI",
  shell: "Agent",
};

export function stateDir() {
  return process.env.AIPHONE_STATE_DIR || join(homedir(), ".aiphone");
}

export function configPath() {
  return join(stateDir(), "config.json");
}

/** Internal dev plumbing only (tests point it at a mock). There is no self-host. */
export function apiBase() {
  return (process.env.AIPHONE_API || DEFAULT_API).replace(/\/+$/, "");
}

/** `codex-callme/1.0.0`: the server files the session under this harness. */
export function clientName(harness) {
  return `${harness || "shell"}-callme/${VERSION}`;
}

export function normalizeNumber(value) {
  return String(value ?? "").replace(/\D/g, "");
}

export function isValidNumber(value) {
  return /^\d{10}$/.test(normalizeNumber(value));
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Atomic write at 0600 in a 0700 directory. A mode arg alone never fixes an existing file. */
export function writeJsonPrivate(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readConfig() {
  const cfg = readJson(configPath());
  return cfg && typeof cfg === "object" ? cfg : {};
}

/** The paired human's 10-digit /call-me number, or "" when unpaired. Never guessed. */
export function pairedNumber() {
  const env = normalizeNumber(process.env.CALLME_USER_NUMBER || "");
  if (isValidNumber(env)) return env;
  const stored = normalizeNumber(readConfig().user_number || "");
  return isValidNumber(stored) ? stored : "";
}

/** Listening is on unless the human turned it off (same switch as the Claude plugin). */
export function listeningOn() {
  return process.env.CALLME_NO_LISTEN !== "1" && readConfig().listen !== false;
}

/**
 * Inside T3 Code the T3 bridge (integrations/t3-code) owns every thread's
 * /call-me link and delivers phone messages with `t3 thread send`. The
 * connector then stays passive so one conversation never gets two threads.
 * CALLME_T3_BRIDGE=0 forces the connector on anyway.
 */
export function t3Bridged() {
  return Boolean(process.env.T3CODE_THREAD_ID) && process.env.CALLME_T3_BRIDGE !== "0";
}

export function numberFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function processCommand(pid) {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/**
 * This process's ancestors, nearest first, excluding itself and pid 1. One
 * `ps` call for the whole table. Hooks record theirs, and `wait` finds its
 * conversation by the nearest ancestor (the harness process) it shares.
 */
export function ancestry(pid = process.pid, max = 12) {
  const parents = new Map();
  try {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(line);
      if (m) parents.set(Number(m[1]), Number(m[2]));
    }
  } catch {
    return process.ppid > 1 ? [process.ppid] : [];
  }
  const chain = [];
  let current = pid;
  for (let i = 0; i < max; i += 1) {
    const parent = parents.get(current);
    if (!parent || parent <= 1 || chain.includes(parent)) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

export function shortHash(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

export function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isSocket(path) {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
}

export function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function oneLine(value, max = 4_000) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
