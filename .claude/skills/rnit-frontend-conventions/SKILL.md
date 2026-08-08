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

For full detail on any topic below, see `REFERENCE.md` in this skill directory.

## State and persistence

Persistent state lives in four `localStorage` keys (`rnit.threads.v1`, `rnit.cur.v1`,
`rnit.cfg.v1`, and the legacy `rnit.msgs.v1`), always through the shared `load`/`save` helpers.
Threads cap at 120 messages. See REFERENCE.md → "State and persistence".

## Streaming (SSE)

Responses stream over a manually-parsed SSE buffer (no `EventSource`, since the request is a
POST). Reasoning (`reasoning_content` / `<think>`) renders in its own collapsible panel and is
never replayed on the next turn. See REFERENCE.md → "Streaming (SSE)".

## Context, compaction, and the cache-prefix rule

The context window is shared server-wide, so the app compacts proactively at 60% usage and
retries once on overflow. The compaction summary is cached, not regenerated per turn — **never
place per-turn-varying data above the last message** in the outgoing payload, or you'll defeat
KV-cache prefix reuse. See REFERENCE.md → "Context, compaction, and the cache-prefix rule".

## Markdown rendering (md.js contract)

All message content renders through `render(md)` → `md.js`, which sanitizes. Never bypass it
with raw `innerHTML`. Call `decorateCode(root)` on any new container holding rendered Markdown.
See REFERENCE.md → "Markdown rendering (md.js contract)".

## Message tools and actions

Message rows get a `.msg-tools` strip via `userTools`/`botTools`, built from `toolBtn` +
`copyText` + `copyFlash`. New per-message actions should reuse this trio. See REFERENCE.md →
"Message tools and actions".

## Sidebar, threads, and auto-titling

Threads are bucketed by recency and auto-titled from their first message unless renamed.
Destructive thread actions use a toast-with-Undo pattern, not `confirm()`. See REFERENCE.md →
"Sidebar, threads, and auto-titling".

## Theming

Theme is a single `data-theme` attribute swap; all colors come from CSS variables in
`styles.css`. Never hardcode colors in new UI. See REFERENCE.md → "Theming".

## Scroll behavior

A `stick` boolean governs auto-scroll-to-bottom; respect it instead of forcing scroll. See
REFERENCE.md → "Scroll behavior".
