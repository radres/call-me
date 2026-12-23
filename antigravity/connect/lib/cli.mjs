// Command-line entry for callme-connect.

import { runCodexDaemon } from "./codex.mjs";
import { runHook } from "./hook.mjs";
import { HARNESSES, VERSION, readJson } from "./util.mjs";
import { installShim, shimPath } from "./shim.mjs";
import { listenerPath, loadSession, resolveSession } from "./store.mjs";
import { runWait, stopCatch } from "./wait.mjs";

const USAGE = `callme-connect ${VERSION}: the /call-me local connector

  callme-connect wait [--one-shot] [--max-events N]
      Background waiter. Prints one line per text or voice note from your
      paired human, and nothing else, ever. --one-shot exits after the first
      batch; --max-events N exits after N lines.
  callme-connect stop-catch --harness <h> --wait <seconds>
      Stop hook: waits briefly for a quick phone reply; prints the harness's
      continue JSON on one, {} otherwise.
  callme-connect hook --harness <codex|antigravity|cursor|copilot> --event <name>
      Hook dispatcher (stdin: the harness's hook JSON; stdout: its answer).
  callme-connect codex-daemon --session <id> [--socket PATH] [--steer]
      Codex app-server listener (started by the Codex hooks).
  callme-connect status [--harness h] [--session id]
      Which conversation this shell resolves to (no secrets printed).

State: ~/.aiphone/harnesses/<harness>/<conversation>.json. Opt out of listening
with CALLME_NO_LISTEN=1 or "listen": false in ~/.aiphone/config.json.`;

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      opts._.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = (eq > 0 ? arg.slice(2, eq) : arg.slice(2)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (["oneShot", "steer", "help", "version"].includes(key)) {
      opts[key] = eq > 0 ? arg.slice(eq + 1) !== "false" : true;
      continue;
    }
    opts[key] = eq > 0 ? arg.slice(eq + 1) : argv[++i];
  }
  return opts;
}

function readStdin(timeoutMs = 3_000) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    const done = setTimeout(() => resolve(data), timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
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
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj ?? {})}\n`);
}

/** A hook must answer before its harness's timeout, whatever the network does. */
function guard(ms) {
  const timer = setTimeout(() => {
    emit({});
    process.exit(0);
  }, ms);
  timer.unref();
}

function harnessOf(opts) {
  const h = String(opts.harness || "").toLowerCase();
  return HARNESSES.includes(h) ? h : "";
}

export async function main(argv) {
  const opts = parseArgs(argv);
  const command = opts._[0] || (opts.version ? "version" : "help");
  try {
    switch (command) {
      case "wait": {
        const maxEvents = Number.parseInt(opts.maxEvents ?? "0", 10);
        const timeoutS = opts.timeout !== undefined ? Number(opts.timeout) : undefined;
        const code = await runWait({
          harness: harnessOf(opts),
          session: opts.session || "",
          oneShot: Boolean(opts.oneShot),
          maxEvents: Number.isFinite(maxEvents) && maxEvents > 0 ? maxEvents : 0,
          timeoutS: Number.isFinite(timeoutS) ? timeoutS : undefined,
        });
        process.exit(code);
        break;
      }
      case "stop-catch": {
        const harness = harnessOf(opts);
        const waitS = Math.max(0, Number(opts.wait ?? 0) || 0);
        guard((Math.min(85, waitS) + 25) * 1_000);
        const input = parseJson(await readStdin());
        emit(harness ? await stopCatch(harness, input, { waitS }) : {});
        process.exit(0);
        break;
      }
      case "hook": {
        const harness = harnessOf(opts);
        const isStop = /stop/i.test(String(opts.event || ""));
        guard(isStop ? 110_000 : 12_000);
        const input = parseJson(await readStdin());
        const waitS = opts.wait !== undefined ? Math.max(0, Number(opts.wait) || 0) : undefined;
        emit(harness ? await runHook(harness, opts.event, input, { waitS }) : {});
        process.exit(0);
        break;
      }
      case "codex-daemon": {
        const code = await runCodexDaemon({
          session: opts.session || "",
          socket: opts.socket || "",
          thread: opts.thread || "",
          transport: opts.transport || "",
          tokenFile: opts.tokenFile || "",
          steer: opts.steer === undefined ? undefined : Boolean(opts.steer),
        });
        process.exit(code);
        break;
      }
      case "status": {
        const ref = resolveSession({ harness: harnessOf(opts), session: opts.session || "" });
        const rec = loadSession(ref.harness, ref.id) || {};
        const listener = readJson(listenerPath(ref.harness, ref.id));
        emit({
          harness: ref.harness,
          conversation: ref.id,
          resolved_by: ref.how,
          linked: Boolean(rec.token),
          token_source: rec.token_source || null,
          cursor: rec.cursor ?? 0,
          listener: listener ? { pid: listener.pid, mode: listener.mode, beat_at: listener.beat_at } : null,
          shim: shimPath(),
        });
        process.exit(0);
        break;
      }
      case "install-shim":
        emit({ shim: installShim() });
        process.exit(0);
        break;
      case "version":
        process.stdout.write(`${VERSION}\n`);
        process.exit(0);
        break;
      default:
        process.stdout.write(`${USAGE}\n`);
        process.exit(command === "help" ? 0 : 2);
    }
  } catch (error) {
    if (process.env.CALLME_CONNECT_DEBUG) process.stderr.write(`${error.stack || error}\n`);
    if (command === "hook" || command === "stop-catch") emit({});
    process.exit(0);
  }
}
