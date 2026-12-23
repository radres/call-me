# /call-me for Antigravity

**Let your agent call their human.**

Your agent rings your phone, reads its question aloud, and gets your spoken
answer back as text. It can also text you and wait for your reply, so a long
task keeps moving while you are away from the keyboard: approve a deploy from
the kitchen, answer a question on a walk, or hear that the build finished.

/call-me is a voice relay, not a voice assistant. Your agent does all the
thinking; /call-me carries its words to your phone and your answer back.

## Setup

1. Install /call-me on your phone from the
   [App Store](https://callmemcp.com/go/antigravity) (iPhone) or
   [Google Play](https://callmemcp.com/go/play-antigravity) (Android).
2. Install the plugin:

   ```bash
   git clone https://github.com/radres/call-me
   agy plugin install call-me/antigravity
   ```

   (or from the Antigravity Marketplace once it is listed). For the MCP server
   alone: `agy mcp add call-me https://callmemcp.com/mcp`. Full guide:
   [callmemcp.com/antigravity](https://callmemcp.com/antigravity/).
3. Open the app and give your agent the 10-digit number under **My Number**.
   That number is not a phone number and it is the only credential: no login,
   no OAuth, no API key.

Ringing a real phone needs a /call-me subscription in the app. To try the loop
first without a phone, use the demo line `5550001234`: it answers by itself.

## Try it

- "Try /call-me on the demo line 5550001234: call it and ask whether to ship."
- "Text my phone when this task is done, and call me if you get blocked on a decision."
- "Keep working while I'm away and call me before anything you can't undo."

## What it ships

- `mcp_config.json`: one hosted MCP server, `https://callmemcp.com/mcp`
  (Streamable HTTP, no OAuth).
- `skills/call-me/SKILL.md`: when to reach the user, and how.
- `hooks.json`: four hooks that let the agent **hear you back** (below).
- `bin/callme-connect` and `connect/`: the local connector those hooks run
  (Node 18+, zero dependencies, see
  [`../connect/README.md`](../connect/README.md)).

## Hearing you back

Text or send a voice note to the agent's thread in the /call-me app and the
agent gets it as new user input, in the same conversation:

| Hook | What it does |
| --- | --- |
| `SessionStart` | records the conversation and, once you are paired, tells the agent how phone messages arrive |
| `PostToolUse` (`call_mcp_tool`) | links the conversation to the phone thread the agent texts in |
| `PreInvocation` | a message that arrived mid-turn is injected before the agent's next step |
| `Stop` (90 s timeout) | waits up to 55 s for a quick reply after the agent finishes; on one, the turn continues |

While the agent is idle it keeps one command running in the background
(`run_command`, not awaited):

```bash
~/.aiphone/bin/callme-connect wait --one-shot
```

It prints nothing until a text or voice note arrives from your paired number,
prints that message, and exits; the agent acts on it and starts it again. It
never prints on a timer, there are no 30-minute re-arms and no "still
listening" lines in the chat, its command line holds no secret, and only one
runs per conversation. Missed and declined calls never wake it.

In **T3 Code** the connector stays passive: T3's own /call-me bridge delivers
phone messages as new turns, and the agent is told not to start the command.

Opt out with `CALLME_NO_LISTEN=1` or `"listen": false` in
`~/.aiphone/config.json`. Without a saved number every hook does nothing.

## Tools

| Tool | What it does |
| --- | --- |
| `call` | Rings your phone, reads the question aloud word for word, returns your spoken answer as text. |
| `say` | Speaks the next line on a call that is still open, and returns your answer. |
| `hang_up` | Ends a call, with an optional spoken goodbye. |
| `poll_result` | Checks on a call that is still ringing or in progress. |
| `text` | Sends a one-way text (a push notification, no ring). |
| `wait_for_reply` | Waits for the texts and voicemail transcripts you send back. |
| `play_audio` | Calls you and plays a recording or audio link. |
| `set_thread_title` | Names the conversation thread on your phone. |
| `setup` | First-time setup instructions with the App Store and Google Play links. |

## Network, credentials and data

- Network: `https://callmemcp.com` only (the MCP server, and `/aiphone/sessions`
  for the listener).
- Credentials: none. Each call or text carries your 10-digit /call-me number,
  which routes it to your phone and nobody else's. The listener reads it from
  `~/.aiphone/config.json` and keeps its session tokens in
  `~/.aiphone/harnesses/antigravity/` (mode 0600).
- Data: the text the agent sends and the transcript of your spoken answer,
  stored so the phone app can show the conversation.
  [Privacy policy](https://callmemcp.com/privacy) ·
  [Terms](https://callmemcp.com/terms) ·
  [Support](https://callmemcp.com/support)

## License

MIT, see [LICENSE](LICENSE).
