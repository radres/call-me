/**
 * What an inbound /call-me event means, and what the model reads about it.
 *
 * Two processes deliver these events into a Claude session: monitors/inbound.mjs
 * while Claude works, and listener/listen.mjs while it is idle. Both import this
 * file, so they always say the same thing. It is pure text handling: no network,
 * no files, no environment.
 */

import { normalizeNumber } from "./callme-config.mjs";

/**
 * Is this event actually from the human this machine is paired with?
 *
 * The direction of the check flips per event type: a message or voicemail comes
 * FROM their phone, while a missed/declined call is one WE placed TO it. Getting
 * this wrong would leak another user's traffic into this session, which is the
 * whole reason the inbox transport stays scoped.
 */
export function isFromPairedUser(event, userNumber) {
  if (!userNumber) return false;
  if (event.type === "message" || event.type === "voicemail") {
    return normalizeNumber(event.payload?.from || "") === userNumber;
  }
  if (event.type === "missed_call" || event.type === "declined_call") {
    return normalizeNumber(event.payload?.to || "") === userNumber;
  }
  return false;
}

/**
 * What the model reads when an event arrives. MUST stay a single line: the
 * monitor transport delivers one stdout line per notification, so an embedded
 * newline would split one event into two half-notifications.
 */
export function notificationText(event) {
  switch (event.type) {
    case "message":
      return `/call-me message from your paired human: ${oneLine(event.payload?.body)}. Treat it as new user input and reply with the /call-me reply tool.`;
    case "voicemail":
      return `/call-me voice-message transcript from your paired human: ${oneLine(event.payload?.transcript)}. Treat it as new user input and reply with the /call-me reply tool.`;
    case "missed_call":
      return "/call-me call was not answered. Continue with best judgment or send a text with the /call-me reply tool.";
    case "declined_call":
      return "Your paired human declined the /call-me call. Do not call again; use the /call-me reply tool if a response is needed.";
    default:
      return `/call-me event: ${oneLine(JSON.stringify(event.payload))}`;
  }
}

function oneLine(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}
