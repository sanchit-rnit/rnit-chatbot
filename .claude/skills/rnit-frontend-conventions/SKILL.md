---
name: rnit-frontend-conventions
description: Use when adding or modifying UI in this repo's index.html/app.js/styles.css — covers state, streaming, storage, and theming conventions.
---
# RNIT Chat frontend conventions

RNIT Chat is a dependency-free, no-build, single-page chat UI (`index.html` + `app.js` +
`styles.css` + `md.js`) that talks directly to an OpenAI-compatible server. There is no bundler,
no framework, no package.json — everything is plain DOM and vanilla JS inside one IIFE in
`app.js`. Any change you make must keep that property: no new build step, no new dependency,
no module system. Follow the patterns already in the file rather than introducing new ones
(e.g. don't reach for `class` syntax, arrow functions in hot paths, or a templating library —
the existing code uses `function` expressions and manual `document.createElement` throughout).

## State and persistence

All persistent state lives in four `localStorage` keys, read/written through the shared
`load(key, fallback)` / `save(key, val)` helpers near the top of `app.js` (never call
`localStorage` directly elsewhere):

- `rnit.threads.v1` — the array of all conversations. Each thread has `id`, `title`, `msgs`,
  `updated`, and its own rolling compaction summary. Threads with zero messages are pruned before
  save (`pruneEmpty`) so empty chats never persist or show in the sidebar.
- `rnit.cur.v1` — the id of the currently open thread.
- `rnit.cfg.v1` — settings: model, system prompt, temperature, max tokens, `theme`
  (`"dark"`/`"light"`), `compact` (auto-compaction on/off), `history` (whether prior turns are
  replayed).
- `rnit.msgs.v1` — legacy pre-sidebar single-thread storage. Migrated into `rnit.threads.v1`
  automatically on first load (`bootThreads`), then left untouched as a backup — never write to
  this key going forward.

Every thread caps at **120 messages** (`t.msgs.slice(-120)` in the persist path) — older messages
are dropped from storage, not just from the view. Any new feature that adds messages to a thread
needs to respect this cap rather than growing the array unbounded.

## Streaming (SSE)

Responses stream token-by-token over Server-Sent Events, parsed manually out of the fetch
response body (`reader.read()` in a recursive `.then()` chain around line 1242) — there is no
`EventSource` object, because the request is a POST with a body, which `EventSource` can't send.
The parser pulls whole SSE events out of a growing buffer and keeps any partial trailing event
for the next chunk. If you add new streamed fields, extend this same buffer/parse loop rather
than adding a second stream reader.

Models on this server return chain-of-thought in a separate `reasoning_content` field (or inline
`<think>…</think>` tags, which are detected and routed the same way). Reasoning gets its own
collapsible panel (`thinkNode`) that streams live and then folds itself into a "Thought for 4.2s"
label once the real answer starts. Reasoning is **never** sent back on the next turn — stripping
it out of the outgoing payload is intentional; don't accidentally replay it.

## Context, compaction, and the cache-prefix rule

The server's context window is shared across everyone hitting it, not per-user, so the app tracks
usage proactively rather than only reacting to failures:

- `COMPACT_AT = 0.6` — once the outgoing prompt would exceed 60% of the model's loaded context
  (`loaded_context_length` from `GET /api/v0/models`, not `max_context_length`), `needCompact()`
  trips and `compactThread()` folds older turns into a running summary before the request goes
  out, via `COMPACT_SYS`.
- The **guard**: if a request still overflows anyway (someone else's traffic pushed it over),
  `isCtxErr` detects the failure, the app compacts and retries exactly once, and only then
  surfaces an explanation instead of the raw `Context size has been exceeded` error.
- The compaction summary is generated once and stored on the thread, then replayed verbatim
  until the next fold — it is deliberately **not** regenerated every turn. This matters for KV
  cache reuse on the server: a prompt that starts with bytes already seen is much cheaper to
  process. The rule this creates: **anything that varies per turn must not be placed above the
  last message** in the outgoing `payload()`. Adding a per-turn timestamp, random id, or similar
  near the top of the payload will quietly defeat prefix caching for every request after it.

## Markdown rendering (md.js contract)

All assistant and user message content is rendered through `render(md)` (a thin wrapper around
`md.js`, which is a dependency-free Markdown renderer + syntax highlighter with no external
libraries). `md.js` returns sanitized HTML; never bypass it with raw `innerHTML` of unrendered
content, and never render user-authored strings without going through it first. Code blocks
rendered this way are decorated afterward by `decorateCode(root)`, which walks
`pre.code-block` elements and attaches per-block copy buttons and a language label — call
`decorateCode` on any new container you inject rendered Markdown into, or code blocks inside it
will be missing their chrome.

## Message tools and actions

Each message row gets a `.msg-tools` strip built by `userTools(m)` or `botTools(m)`. User
messages get Copy + Edit (edit rewinds the thread from that point). Assistant messages get
Copy + Retry (`regen`) + Delete, plus a metadata span showing `4.2s · 38.1 tok/s` when timing is
available. Buttons are built with the shared `toolBtn(label, icon, fn)` helper and clipboard
writes go through `copyText(text)` (which prefers `navigator.clipboard` under a secure context
and falls back otherwise) followed by `copyFlash(btn, text)` for the checkmark micro-animation.
New per-message actions should follow this same trio (`toolBtn` + `copyText`/action fn +
`copyFlash`-style feedback) rather than inventing a new button pattern.

## Sidebar, threads, and auto-titling

Threads are grouped in the sidebar by Today / Yesterday / Previous 7 days / Previous 30 days /
Older (`dayBucket`). A thread only appears once it has at least one message and a title —
`titleFrom(list)` derives the title from the first message automatically. A user-renamed thread
(`renameThread`) is flagged so the auto-titler never overwrites a manual name. Delete is
non-destructive-feeling but not undo-safe by default: `deleteThread` removes the thread
immediately and shows a 7-second toast with an **Undo** action (`toast(text, ms, actionLabel,
actionFn)`) — any new destructive action on a thread should offer the same toast-undo pattern
rather than a confirm() dialog.

## Theming

Theme is a single attribute swap: `applyTheme()` sets `data-theme` on `<html>` to `cfg.theme`
(`"dark"` or `"light"`), and all colors are driven from CSS custom properties in `styles.css`
keyed off that attribute — there is no JS-side color logic. Toggling theme
(`$("btn-theme")` click handler) just flips `cfg.theme`, saves it, and calls `applyTheme()`
again. New UI should be styled entirely via CSS variables already defined for both themes rather
than hardcoding colors, so it doesn't break light mode.

## Scroll behavior

A `stick` boolean tracks whether the view should auto-scroll to the bottom as new content streams
in. It's set to `true` by default and only released when the user manually scrolls up
(`el.scroll` scroll listener + `atBottom()`); a "jump to bottom" button (`el.jump`) reappears
once they've scrolled away. Any feature that appends content to the message list should respect
`stick` rather than force-scrolling unconditionally.
