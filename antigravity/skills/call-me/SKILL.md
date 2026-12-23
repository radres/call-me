---
name: call-me
description: Ring the user's phone with a question and get their spoken answer back as text, or send them a text, through the /call-me MCP server. Use when the user says "call me", "ring me", "text my phone", "phone me if something comes up", asks you to keep working while they are away from the keyboard, or when a long task is blocked on a decision only they can make.
---

# /call-me

/call-me is a voice relay, not a voice assistant. You do all the thinking.
It rings the user's phone (iPhone or Android), reads your text aloud word for
word, and hands their spoken reply back to you as text. It can also send them a
text and wait for their reply.

The tools come from the `callmemcp` MCP server in this plugin: `call`, `say`,
`hang_up`, `poll_result`, `text`, `wait_for_reply`, `play_audio`,
`set_thread_title` and `setup`.

## The number

Every `call` and `text` needs `to`: the 10-digit number the /call-me app shows
under **My Number**. It is not a regular phone number, and it is the only
credential. There is no login, OAuth or API key.

1. If `~/.aiphone/config.json` exists, use its `user_number`.
2. Otherwise ask the user for the number. If they do not have the app yet, call
   `setup` and show these links: [Download /call-me from the App Store](https://callmemcp.com/go/antigravity)
   or [get it on Google Play](https://callmemcp.com/go/play-antigravity).
3. With the user's permission, save it to `~/.aiphone/config.json` as
   `{"user_number": "<10 digits>"}` (directory mode 700, file mode 600) so the
   next session does not ask again.

Never guess a number, reuse one from an example, or use one the user did not
give you.

To try the loop without ringing anyone, use the demo line `5550001234`. It
answers by itself and says so.

## Asking a question

1. `call` with `to` and a short `question` that includes the options ("Tests are
   green. Merge to main, or wait for review?").
2. `status: "completed"` carries the answer in `transcript`. Act on it.
3. `status: "ringing"` or `"in_call"` means it has not settled yet. Pass
   `call_id` and `session_token` to `poll_result`; one or two polls settle it.
4. If the result says `"open": true`, the line is still up: reply with `say`,
   and end with `hang_up` as soon as you are done.
5. `missed` or `declined`: do not call again. Send one `text` with the same
   question, then `wait_for_reply` with the `session_token`.

Up to 2000 characters per call, about two minutes of speech; for a decision,
keep it answerable in one sentence. Never put anything the user must read back
character by character (codes, account numbers, long URLs) in spoken text: send
it with `text` first and refer to it in the call.

## Texting

`text` sends a push notification with no ring. Use it for status updates and
for anything that can wait. Pass the `session_token` from earlier results so
everything lands in one thread on the phone, and name that thread once with
`set_thread_title` (3 to 5 words). Recordings and audio links go to
`play_audio`.

## When the user writes back

The plugin's hooks bring the user's phone messages into this conversation. A
line that starts with `/call-me message from your paired human:` or
`/call-me voice-message transcript from your paired human:` is the user
talking: treat it as new user input, act on it, and answer with `text`,
passing the `session_token` the line carries so your answer lands in the same
phone thread. It can arrive as a system step mid-turn, as a continuation after
you stop, or as the output of the background listener.

### The background listener

If a system message tells you to keep `~/.aiphone/bin/callme-connect wait --one-shot`
running, start it with `run_command` in the background and do not wait for it.

- It prints nothing until the user sends a message, prints that message and
  exits. When it finishes, act on what it printed, then start it again the same
  way.
- Run exactly that command: no extra arguments, redirects, pipes or `sleep`
  loops, and never two at once (a new one replaces the old).
- Never poll on a timer and never write "still listening" or similar into the
  chat. Silence means nobody wrote.
- If its line repeats a reply you already got from `wait_for_reply`, it is the
  same message: do not act on it twice.
- In T3 Code, do not start it: T3's bridge delivers phone messages as new turns.

## Etiquette

- Text first. Call when the answer is blocking or the user asked for a call.
- One call and one text per question is the ceiling. Do not retry in a loop.
- It only reaches the user who gave you the number, never other people or
  phone numbers.
- If you are about to end your turn with a question the user has not answered,
  call or text it first. Once your turn ends, nobody will ask it.
- If a result says the number is not active, tell the user: reaching a real
  phone needs the subscription in the /call-me app, and you cannot fix that.
