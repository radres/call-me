# /call-me for Claude Code

Claude calls and texts your phone (iPhone or Android) when it needs you. When it hits a question it can't answer alone, it rings you and reads the question aloud. What you say back is transcribed and handed to Claude as text. Claude can also send you texts, and your replies come straight back into the session.

It only ever reaches you, the person who paired the phone. It cannot call or text anyone else.

## Setup

1. Install /call-me from the [App Store](https://apps.apple.com/app/call-me/id6789575165) or [Google Play](https://play.google.com/store/apps/details?id=com.serdaroztetik.callmeai) and open it. It shows your 10-digit number. Calls need an active subscription in the app.
2. Install the plugin. From Claude's plugin directory, or in Claude Code:

   ```
   /plugin install call-me --marketplace radres/call-me
   ```

3. Start a new session and ask Claude to set up /call-me. Read your number back when it asks. Pairing rings your phone once to prove it works.

Try it:

- "Call me when the tests are done and tell me what failed."
- "Text me which branch to merge, then wait for my answer."
- "I'm going out. If you need a decision, call me."

## Tools

- `call`, `say`, `hang_up`: ring you, speak the next line, end the call
- `text`, `reply`: send you a text, or answer one you sent
- `play_audio`: play a recording to you as a call
- `wait_for_answer`: give you time to answer at the keyboard before your phone gets involved
- `set_title`: name this session's thread in your app
- `setup`, `pair`, `identity`, `settings`: pairing and settings

## What it runs on your computer

Everything is plain JavaScript in this folder, run with `node`. There are no dependencies, nothing is downloaded, and no tool or instruction is fetched at run time.

| What | When | What it does |
| - | - | - |
| MCP server, `server/` | While a session is open | Provides the tools above |
| Hook, `hooks/stop-reachability.mjs` | A turn ends | If the turn ended on an open question, starts a grace period of 2 minutes. Only in sessions that used /call-me, unless you turn on `remind_every_session` |
| Monitor, `monitors/answer-waiter.mjs` | While a session is open | Times that grace period. If you stay silent, it wakes Claude, and Claude decides whether to text or call you |
| Hook, `hooks/answer-seen.mjs` | You send a prompt, or the session ends | Cancels the grace period |
| Monitor, `monitors/inbound.mjs` | While a session is open | Hands Claude the texts, voice messages and calls you send this session from the app |
| Hook, `listener/listen.mjs` | A session starts or a turn ends | Does the same while the session is idle. It runs in the background until the session ends, for up to a day |
| Hook, `hooks/title-nudge.mjs` | You send a prompt | Does nothing unless you turn on `list_sessions` |

No hook or monitor calls or texts anyone. Only Claude does, with the tools.

## What it changes on your computer

It writes in one folder, `~/.aiphone`, readable only by you:

- `config.json`: your 10-digit number and the settings below
- `claude-*.json` and `hook-stamps/`: for each session, its thread number and session token (issued by /call-me for that session), what has been read, and timers. Files not touched for 30 days are deleted when a session starts

It does not change your Claude Code settings, your `CLAUDE.md`, your shell or any other file, and it does not install anything else.

## Settings

Ask Claude to change these. They apply to every Claude Code session on this computer, and Claude changes one only when you ask or say yes.

| Setting | Default | What it does |
| - | - | - |
| `remind_every_session` | off | Watch for open questions in every session, not only the ones that used /call-me |
| `answer_grace_seconds` | 120 | How long you get to answer at the keyboard first |
| `listen` | on | Let sessions that used /call-me receive what you send from the app |
| `list_sessions` | off | List every Claude Code session on this computer in your app, so you can text or call any of them |

You can also turn parts off with environment variables: `CALLME_NO_LISTEN=1` (listening) and `CALLME_NO_STOP_REMINDER=1` (the open-question reminder).

## What it sends, and where

The plugin contacts one host, `https://callmemcp.com`, which is the /call-me service.

- What Claude says or texts to you, your number, the plugin's version, and the session's thread name (the project folder's name until Claude titles it)
- While listening, a request that asks whether you sent something
- With `list_sessions` on, a short title and a one-sentence summary of each session
- If Claude plays you a local recording, that file. It is deleted after a day

It does not send your prompts, your code or your files on its own. On a call, your speech is transcribed by the service. See the [privacy policy](https://callmemcp.com/privacy) and [terms](https://callmemcp.com/terms).

## Remove it

Uninstall the plugin in `/plugin`, and delete `~/.aiphone` to remove your number and the session files.

## Something not working?

- **No tools:** check that the plugin is enabled in `/plugin`, then start a new session.
- **"Not paired":** ask Claude to set up /call-me and read it the number in the app.
- **A text says it was not shown:** notifications for /call-me are off on the phone.
- **Replies don't arrive:** check that `listen` is on, and that the session has texted or called you once.

Need help? Write to info@callmemcp.com or open an issue on [github.com/radres/call-me](https://github.com/radres/call-me/issues).

## License

MIT
