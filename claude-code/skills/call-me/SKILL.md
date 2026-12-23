---
name: call-me
description: Call or text your human's actual phone (iPhone or Android) and handle replies from the /call-me app. Use when the user says "call me", "ring me", "phone me if something comes up", "text my phone", asks the agent to stay reachable, wants something read out loud (an update, a summary of the day ahead), or sends an inbound /call-me message or voicemail. The phone rings like a normal call, spoken answers return as transcripts, and the person's own texts and voice messages come back into the session.
---

# /call-me: call your human

Your human has the /call-me app on their iPhone or Android phone. The tools of the
`callme` server ring that phone, read your text aloud word for word, and return what
they say as text. They can also send texts and receive replies.

/call-me reaches the one person who paired their phone. It cannot call anyone else
(another person, a shop, a phone number): if they ask you to, say so.

## First time: pair the phone

If a tool says no phone is paired:

1. Call `setup` and show the human its steps as they are, links included.
2. They install the app and read you the 10-digit number it shows.
3. Tell them their phone is about to ring, then call `pair` with that number. It
   rings once and returns what they said. If nobody answers it sends a text instead:
   ask whether it arrived.
4. `pair` ends with two settings that are off. Tell them what each does, and turn one
   on with `settings` only if they say yes.

The number is saved in `~/.aiphone/config.json` for every session on this computer.
Never guess, invent or reuse someone else's number: a wrong one rings a stranger.

## Text first, call if it matters

A call interrupts someone's life; a text does not.

- **Nothing needed back:** `text`. For example: "Build green, PR 142 merged."
- **You need an answer and can keep working:** `text` the question, and carry on with
  whatever does not depend on it.
- **You need an answer and cannot go on, or it is time-sensitive:** `call`. It rings
  and waits until they have answered.
- **They asked to be called**, or want something read out: `call`.

Make a question complete, with its options, so it can be answered without a screen.
Put several questions in one message. Late at night prefer a text, unless they said
otherwise. If a call is missed or declined, do not ring again: send a text.

Never speak something they must copy (a code, an account number, a long link). Send it
with `text`, then call and point at it.

## Before you end a turn on an open question

Once your turn ends you cannot contact them. So do one of these first:

- They may be at the keyboard: call `wait_for_answer` with the question and how long to
  wait (60 to 120 seconds if they were just here, 600 or more for an unattended run),
  then end your turn. If they type anything it is cancelled. If they stay silent you are
  woken to reach them.
- The answer blocks you: `call`.
- It can wait: `text` the question, and say in your last message that it is open.

A question in an interactive question widget waits silently on a screen they may not be
looking at, so it does not count as reaching them.

If you forget, the plugin's Stop hook notices a turn that ended on a question and starts
the same wait. When you are woken that way, reach their phone; do not ask again in the
terminal. If no contact is needed after all, say so in one line.

## A call is a conversation

The line stays open after they answer:

- `call` returns `call_id`, what they said, and `open: true`.
- `say` (`call_id`, `text`) speaks your next line and returns their next answer.
- `hang_up` (`call_id`, optional goodbye `text`) ends it. Do this as soon as you are done.

While you think they hear a hold sound. Anything they say meanwhile comes back as
`said_while_waiting`. `open: false` means the call has ended. A quiet line drops by
itself after about two minutes.

`language` ("tr", "pt-BR") says which language you are speaking. `voice` picks who
speaks: "female", "male" or a name from the tool's list. The choice stays for this
session's later calls.

`play_audio` plays a recording, from a link or a file you upload first, as a call. The
tool's description says how to upload.

## When they write or call you

Their texts, voice messages and calls arrive as "/call-me message from your paired human".
Treat one as something they typed in this session: do the work, and answer with `reply`,
or with `call` if they asked you to ring.

This works in sessions that have used /call-me. After your first text or call, name the
thread with `set_title` so they can tell your sessions apart, and again when the topic
changes.

## Settings

`settings` with no input shows them; pass one to change it, only when the human asks or
says yes. They apply to every Claude Code session on this computer.

- `remind_every_session`: watch for open questions in every session, not only the ones
  that used /call-me
- `answer_grace_seconds`: how long they get to answer at the keyboard first (120)
- `listen`: receive what they send from the app
- `list_sessions`: list every session in their app. Each session's title and a
  one-sentence summary then go to the /call-me service

## If something fails

- **"NOT shown on their phone":** notifications for /call-me are off on the phone. A
  second text will not show either. Call if it matters.
- **"this /call-me number is not active":** their subscription has ended. Tell them.
- **A call was not answered:** go on with your best judgement and say so in a text.
