// The two listeners a harness without a socket API gets:
//
//   wait        the background command (Antigravity run_command, Cursor Shell
//               with notify_on_output, Copilot async bash). Silent while
//               quiet: it prints ONLY a paired human's text or voice note,
//               one line each, and never on a timer. --one-shot exits after
//               the first batch (the harness's task-finished wake does the
//               rest); --max-events N exits after N lines (Cursor caps output
//               matches per command).
//   stop-catch  a short synchronous Stop hook: right after a turn ends it
//               waits a little for a quick phone reply and, if one comes,
//               keeps the conversation going with the harness's own continue
//               JSON. Quiet: `{}`.
//
// Neither ever texts or rings: they only read GET /sessions/events.

import { fstatSync, writeSync } from "node:fs";
import { getEvents } from "./api.mjs";
import { humanEvents, wakeText } from "./events.mjs";
import { MAX_CONTINUES, continueOutput, parseInput } from "./harness.mjs";
import { ensureToken } from "./link.mjs";
import {
  beatListener,
  claimEvents,
  cursorFor,
  dropToken,
  liveListener,
  loadSession,
  ownsListener,
  releaseListener,
  resolveSession,
  takeListener,
  touchFromHook,
  updateSession,
} from "./store.mjs";
import {
  listeningOn,
  numberFromEnv,
  pairedNumber,
  readConfig,
  sleep,
  sleepSync,
  t3Bridged,
} from "./util.mjs";

function writeAll(fd, text) {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) {
    try {
      off += writeSync(fd, buf, off, buf.length - off);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      sleepSync(5);
    }
  }
}

/** A command line redirected to a file must not turn the waiter into a file writer. */
function stdoutIsFile() {
  try {
    return fstatSync(1).isFile();
  } catch {
    return false;
  }
}

export async function runWait({ harness = "", session = "", oneShot = false, maxEvents = 0, timeoutS } = {}) {
  if (stdoutIsFile()) {
    process.stderr.write("callme-connect wait: stdout is a file; it only prints to the harness.\n");
    return 0;
  }
  const { harness: h, id } = resolveSession({ harness, session });
  takeListener(h, id, oneShot ? "wait-one-shot" : maxEvents ? "wait-max" : "wait");
  const leave = () => {
    releaseListener(h, id);
    process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, leave);
  process.on("exit", () => releaseListener(h, id));

  const pollWait = numberFromEnv("CALLME_POLL_WAIT_S", 50);
  const idleMs = numberFromEnv("CALLME_IDLE_CHECK_MS", 10_000);
  const maxRun = (timeoutS ?? numberFromEnv("CALLME_WAIT_MAX_S", 86_400)) * 1_000;
  const deadline = Date.now() + maxRun;
  const startParent = process.ppid;
  let printed = 0;
  let backoff = 2_000;

  while (Date.now() < deadline) {
    if (!ownsListener(h, id)) return 0; // a newer waiter took over
    if (process.ppid !== startParent || process.ppid <= 1) return 0; // the harness is gone
    beatListener(h, id);

    const number = pairedNumber();
    if (!number || !listeningOn()) {
      await sleep(idleMs);
      continue;
    }
    const token = await ensureToken(h, id);
    if (!token) {
      await sleep(idleMs);
      continue;
    }

    let res;
    const polledAt = Date.now();
    try {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
      res = await getEvents({
        token,
        cursor: cursorFor(loadSession(h, id), token),
        wait: Math.min(pollWait, remaining),
        to: number,
        harness: h,
      });
      backoff = 2_000;
    } catch (error) {
      // 401/404: the session is gone. Forget it; the next round re-links.
      if (error.status === 401 || error.status === 404) dropToken(h, id, token);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
      continue;
    }
    if (!ownsListener(h, id)) return 0;

    let lines = 0;
    claimEvents(h, id, token, res.events, res.cursor, (events) => {
      const human = humanEvents(events, number);
      if (!human.length) return;
      writeAll(1, `${wakeText(human, token)}\n`);
      lines = human.length;
    });
    printed += lines;
    if (lines && oneShot) return 0;
    if (maxEvents && printed >= maxEvents) return 0;
    // Never hammer the API: a poll that came back at once with nothing for us
    // (a stranger's text, a missed call, wait=0) is followed by a pause.
    if (!lines && Date.now() - polledAt < 500) await sleep(1_000);
  }
  return 0;
}

/** Seconds a Stop catch waits: env, then config `stop_catch_s`, then the hook's --wait. */
function stopCatchSeconds(fallback) {
  const env = numberFromEnv("CALLME_STOP_CATCH_S", -1);
  if (env >= 0) return env;
  const stored = Number(readConfig().stop_catch_s);
  if (Number.isFinite(stored) && stored >= 0) return stored;
  return fallback;
}

export async function stopCatch(harness, input, { waitS = 0 } = {}) {
  const quiet = {};
  const p = parseInput(harness, input);
  if (!p.conversationId || p.aborted || t3Bridged() || !listeningOn()) return quiet;
  const number = pairedNumber();
  if (!number) return quiet;
  const id = p.conversationId;

  touchFromHook(harness, p);
  // Loop guard: a run of continuations with no new prompt in between stops here.
  const max = numberFromEnv("CALLME_STOP_MAX_CONTINUES", MAX_CONTINUES[harness] ?? 8);
  const rec = updateSession(harness, id, (r) => {
    if (!p.continued) r.continues = 0;
  });
  if ((rec.continues || 0) >= max || (p.loopCount || 0) >= max) return quiet;

  const token = await ensureToken(harness, id);
  if (!token) return quiet;

  // A background waiter already listens: just take what has already arrived.
  const seconds = liveListener(harness, id) ? 0 : Math.min(85, stopCatchSeconds(waitS));
  const deadline = Date.now() + seconds * 1_000;
  for (;;) {
    // Round up: the last poll covers the deadline (at most a second over)
    // instead of turning the final second into back-to-back wait=0 polls.
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
    const polledAt = Date.now();
    let res;
    try {
      res = await getEvents({
        token,
        cursor: cursorFor(loadSession(harness, id), token),
        wait: Math.min(remaining, 55),
        to: number,
        harness,
      });
    } catch (error) {
      if (error.status === 401 || error.status === 404) dropToken(harness, id, token);
      return quiet;
    }
    let text = "";
    claimEvents(harness, id, token, res.events, res.cursor, (events) => {
      const human = humanEvents(events, number);
      if (human.length) text = wakeText(human, token);
    });
    if (text) {
      updateSession(harness, id, (r) => {
        r.continues = (r.continues || 0) + 1;
      });
      return continueOutput(harness, text);
    }
    if (Date.now() >= deadline - 250) return quiet;
    if (Date.now() - polledAt < 500) await sleep(Math.min(1_000, Math.max(0, deadline - Date.now())));
  }
}
