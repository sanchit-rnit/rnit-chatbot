# RNIT Chat

A ChatGPT-style web interface for the office Mac Studio's OpenAI-compatible server.

## Running it

Double-click `index.html`. That's it — there is no build step, no `npm install`, no server to start.

If your browser is fussy about `file://` (Safari can be), serve the folder instead:

```
python -m http.server 5173
```

…then open <http://localhost:5173>.

## Why there's no backend

The Mac Studio returns `Access-Control-Allow-Origin: *`, so the browser is allowed to call
it directly. A proxy would only add a second process to keep alive. The trade-off: the page
must be opened on a machine that can reach `rnitmac.faceify.in`, and anyone with the page has
whatever access the server grants — there is no auth layer here because the server doesn't ask
for one.

## Multiple people at once

This works, with one caveat worth planning around.

Nothing is shared on the client side: there's no session and no server-side state, so each
person's browser keeps its own chats in its own `localStorage`. Serve the folder once from a
machine everyone can reach (`python -m http.server 5173`) rather than handing out copies —
same page for everyone, private history each, and fixes don't have to be re-copied. The only
way two people share history is sharing a browser profile.

The Mac holds up better than you'd expect: LM Studio batches concurrent requests rather than
serialising them. Measured with `gemma-4-26b-a4b`:

| Concurrent users | Time each |
| --- | --- |
| 1 | 13s |
| 3 | 20s |
| 6 | 61s for four, 84s for the last two |

So roughly four run in parallel and the rest queue.

**The caveat is context, not speed** — the window is shared, so people knock each other over
long before the Mac runs out of compute. See [Context and compaction](#context-and-compaction).
At 8192 that starts almost immediately; **loaded at 65536 it's a non-issue for a small team.**
The second ceiling is Cloudflare's hard 120s origin timeout: six concurrent users already hit
84s, so past roughly eight you'd see 524s regardless. Both ceilings disappear on the office LAN —
see [CLAUDE-CODE.md](CLAUDE-CODE.md), which covers loading the model with a real context length
and serving on the local network.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Markup and layout |
| `styles.css` | All styling, light + dark theme |
| `app.js` | Chat state, SSE streaming, settings, persistence |
| `md.js` | Dependency-free Markdown renderer + syntax highlighter |

## The thinking panel

The models on this server (Gemma 4, Qwen 3.6, gpt-oss) return their chain of thought in a
separate `reasoning_content` field, and it's usually **most of the output** — "say hi in five
words" spent 610 of 643 tokens thinking. So reasoning gets its own collapsible panel that
streams live, then folds itself away once the real answer starts, leaving a "Thought for 4.2s"
label you can click to reopen.

Models that instead inline their reasoning in `<think>…</think>` tags are detected and routed to
the same panel.

Reasoning is **not** sent back to the server on the next turn — it's the model's scratchpad, and
replaying it wastes context.

## Context and compaction

The server's context window is a **pool shared by everyone chatting at once**, not an
allowance per person. This is worth internalising, because it's the thing most likely to
break a busy day. Measured against the Mac at its current 8192:

| Sent | Total demand | Result |
| --- | --- | --- |
| one ~6k-token prompt | 6k | fine |
| two ~3k-token prompts together | 6k | fine |
| two ~6k-token prompts together | 12k | **both fail** |

So a prompt that worked a minute ago can fail because a colleague is mid-answer — and it
fails as a bare `Context size has been exceeded`, which points nowhere useful.

Three things deal with this:

**The readout** under the composer (`5.5k / 8.2k`) is the live size of what this chat sends
versus the model's window, read from `GET /api/v0/models` — specifically `loaded_context_length`,
the size the model was actually loaded with, not `max_context_length`, which is only the ceiling
it *could* have had. It turns amber past 60%. If the server isn't LM Studio the readout hides
itself and compaction stays off, rather than guessing a window size.

**Auto-compaction** folds older turns into a running summary once the chat passes 60% of the
window, bringing it back to roughly 35%. The folded messages **stay on screen** — you keep your
history; only the model's copy shrinks. A marker shows how many were folded, and the summary
itself is one click away, because compaction is lossy and shouldn't be invisible. How much gets
folded adapts to what's in the thread: a fixed message count doesn't survive an 8k window, where
six long answers bust the threshold on their own.

**The guard** catches an overflow anyway — someone else's traffic can cause one at any size —
compacts, and retries once. If there's nothing left to fold it explains the shared window instead
of surfacing the raw error.

Turn it off with **Auto-compact long chats** in settings. The guard still runs.

## Caching, and why the summary doesn't move

LM Studio reuses its KV cache when a prompt starts with bytes it has already processed, which is
most of the win on a long chat. Measured on the Mac with a ~4.7k-token prompt:

| Request | Time |
| --- | --- |
| cold prefill | 7.9s |
| same prefix, one turn appended | **4.4s** |
| fresh content, same size | 8.9s |

The second was nearly twice as fast while sending *more* tokens, purely because the prefix hadn't
changed. A normal chat gets this for free — it only ever appends.

The catch is that compaction rewrites the prefix, so the summary is **generated once and stored**
on the thread, then replayed verbatim until the next fold. Re-summarising every turn would look
identical on screen and quietly cost a cache miss every message. **Anything that varies per turn
must not go above the last message** in `payload()`, or the cache misses every time.

## Chat history

Past conversations live in the left sidebar, grouped by Today / Yesterday / Previous 7 days /
Previous 30 days / Older. A chat is auto-titled from your first message and only appears once
it has one — starting a new chat doesn't litter the list with blanks.

- **Rename**: the pencil icon, or double-click the title. A renamed chat keeps its name; the
  auto-titler won't overwrite it.
- **Delete**: the trash icon, with a 7-second **Undo** in the toast.
- **Search** matches both titles and message text, so you can find a chat by something the
  model said in it.
- **Collapse** the sidebar with the `‹` button; the state is remembered.

All of it is `localStorage` in your browser — nothing is uploaded, and it does not follow you
to another machine. Each chat keeps its last 120 messages.

## Features

- Streaming responses, token by token, with a Stop button
- Model picker, populated live from `GET /v1/models`
- Markdown: code blocks with highlighting and copy buttons, tables, lists, quotes
- Edit any message (rewinds the thread), retry any response, copy, delete
- System prompt, temperature, max tokens, streaming on/off
- Light/dark theme
- Speed readout per response (`4.2s · 38.1 tok/s`)
- Context readout, auto-compaction, and a guard for the server's shared window

## Shortcuts

| Key | Action |
| --- | --- |
| `Enter` | Send |
| `Shift+Enter` | Newline |
| `/` | Focus the composer |
| `Ctrl/Cmd+K` | New chat |
| `Esc` | Close menus, cancel a rename, or stop generating |

## Storage keys

| Key | Contents |
| --- | --- |
| `rnit.threads.v1` | All conversations, each with its rolling compaction summary |
| `rnit.cur.v1` | Which one is open |
| `rnit.cfg.v1` | Settings (model, system prompt, theme, sidebar state) |
| `rnit.msgs.v1` | Pre-sidebar single thread. Migrated automatically on first load, then ignored — left in place as a backup. |

## Settings worth knowing

**Send chat history** (on by default) replays the whole thread each turn — that's what makes it
a conversation. Turning it off makes every message a fresh single-turn request, which is faster
and cheaper on context, but the model won't remember anything you said.

**Auto-compact long chats** (on by default) keeps long conversations inside the server's shared
window by folding older turns into a summary. See [Context and compaction](#context-and-compaction).
Off means long chats will eventually fail instead — the guard will explain why, but it can't fix it.

**Server** points at `https://rnitmac.faceify.in/v1`. Note `https` — the `http` URL 301-redirects,
and browsers drop POST bodies across redirects, so http would break sending.

## Troubleshooting

**Dot is red / "Offline"** — the Mac Studio is asleep or off the network. Open
<https://rnitmac.faceify.in/v1/models> directly to confirm.

**First message to a model is slow** — the server loads it into memory on demand. Later messages
are fast.

**A model returns an error** — not everything on the server does chat. Embedding and Whisper
models are filtered out of the picker, but the OCR/vision ones will appear and may behave oddly
on plain text.

**"The server ran out of context"** — the window is shared with everyone on the Mac, so a
colleague mid-answer can push you over it. Usually it passes in a moment; the app compacts and
retries once on its own. If it keeps happening the model is loaded with too small a window —
check `loaded_context_length` at <https://rnitmac.faceify.in/api/v0/models> and see
[CLAUDE-CODE.md](CLAUDE-CODE.md) for reloading it larger. 8192 is too small for several people;
65536 is comfortable.

**The context readout doesn't appear** — the app reads the window from LM Studio's
`/api/v0/models`. Against a different OpenAI-compatible server that endpoint won't exist, so the
readout hides and compaction stays off rather than guessing. Chat itself still works.
