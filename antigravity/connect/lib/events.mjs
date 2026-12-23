// What an inbound /call-me event means and what the model reads about it.
// Pure: no network, no fs. Mirrors integrations/claude-code/lib/inbound-events.mjs
// so every harness says the same thing.

import { normalizeNumber, oneLine } from "./util.mjs";

/**
 * Only what the human SENT wakes anything. A missed or declined call is the
 * agent's own call coming back: the call tool already reported it, and waking a
 * session for it invites a ring-again loop (the missed-call loop guard).
 */
export const HUMAN_SENT = new Set(["message", "voicemail"]);

/**
 * Is this event from the human this machine is paired with? A message or
 * voicemail comes FROM their phone; a missed/declined call went TO it.
 */
export function isFromPairedUser(event, userNumber) {
  if (!userNumber || !event) return false;
  if (event.type === "message" || event.type === "voicemail") {
    return normalizeNumber(event.payload?.from || "") === userNumber;
  }
  if (event.type === "missed_call" || event.type === "declined_call") {
    return normalizeNumber(event.payload?.to || "") === userNumber;
  }
  return false;
}

export function humanEvents(events, userNumber) {
  return (Array.isArray(events) ? events : []).filter(
    (event) => HUMAN_SENT.has(event?.type) && isFromPairedUser(event, userNumber),
  );
}

/**
 * One line per event, always: Cursor counts output lines, and a line is a
 * whole notification everywhere. It carries the session token so the reply
 * lands in the same phone thread even when the connector opened that thread.
 */
export function eventLine(event, token) {
  const reply = token
    ? ` Treat it as new user input and answer with the callmemcp text tool (session_token ${token}) so the reply lands in the same phone thread.`
    : " Treat it as new user input and answer with the callmemcp text tool.";
  switch (event.type) {
    case "message":
      return `/call-me message from your paired human: ${oneLine(event.payload?.body) || "(empty)"}.${reply}`;
    case "voicemail":
      return `/call-me voice-message transcript from your paired human: ${oneLine(event.payload?.transcript) || "(empty)"}.${reply}`;
    default:
      return `/call-me event: ${oneLine(JSON.stringify(event.payload ?? {}))}`;
  }
}

export function wakeText(events, token) {
  return events.map((event) => eventLine(event, token)).join("\n");
}

export function eventId(event) {
  const id = Number(event?.id);
  return Number.isFinite(id) ? id : 0;
}
