# Claude Code on the office Mac Studio

You don't need a proxy. LM Studio 0.4.1+ serves Anthropic's own Messages API at
`/v1/messages`, and the Mac already does — so Claude Code talks to it directly.

Verified working on 15 Jul 2026: Claude Code read a file via its Read tool and answered
correctly, using `google/gemma-4-26b-a4b` on the Mac.

## Run it

From this folder, in PowerShell:

```powershell
.\rnit-claude.ps1
```

That's Claude Code, pointed at the Mac, on `gemma-4-26b-a4b`. Options:

```powershell
.\rnit-claude.ps1 -P "explain what this repo does"     # one-shot, no TUI
.\rnit-claude.ps1 -Model "gemma-4-12b-it"              # smaller/faster
.\rnit-claude.ps1 -Base "http://192.168.x.x:1234"      # LAN, see below
```

The script sets the env vars **for that process only**, so your normal `claude`
(on Anthropic's servers) keeps working everywhere else. Don't set these globally
or you'll silently redirect your real Claude Code at the Mac.

Under the hood it's just:

```powershell
$env:ANTHROPIC_BASE_URL   = "https://rnitmac.faceify.in"
$env:ANTHROPIC_AUTH_TOKEN = "lmstudio"
# and ANTHROPIC_API_KEY must be UNSET, or it wins and Claude Code calls Anthropic
claude --model google/gemma-4-26b-a4b
```

## Which models work

Every chat model on the Mac reports `"capabilities": ["tool_use"]` and all five were
verified doing a full agent loop (call tool → read result → answer):

| Model | Tool use | Through the Cloudflare URL |
|---|---|---|
| `google/gemma-4-26b-a4b` | yes | **works — but only when loaded with ≥32k context.** Verified end-to-end at 262k ctx (~76s/task). Fails with a 500 at 8k ctx. |
| `qwen/qwen3.6-27b` | yes | **times out** (Cloudflare 524 at ~130s). Reasons for too long to fit the tunnel's 120s cap. Should be fine over LAN. |
| `openai/gpt-oss-20b` | yes | untested end-to-end |
| `gemma-4-12b-it` | yes | untested end-to-end |
| `google/gemma-4-12b-qat` | yes | untested end-to-end |

`mlx-community/gemma-4-26b-a4b-it` returns HTTP 500 — don't use it.

Gemma is the one that works through the tunnel, because it thinks briefly and finishes inside
120s. Qwen is the stronger coding model but needs the LAN path.

## Context: the setting that actually decides whether this works

**Claude Code's prompt measures 25,519 tokens.** That is not a guess — it's from the Mac's
own error:

```
request (25519 tokens) exceeds the available context size (8192 tokens),
try increasing it    {"n_prompt_tokens":25519, "n_ctx":8192}
```

Every model *supports* 262k, but that's `max_context_length` — the ceiling of what it
**could** be loaded with. What matters is `loaded_context_length`, chosen when the model is
loaded into memory, and it is often much smaller. A model loaded at LM Studio's small
default (8192) **cannot run Claude Code at all**, no matter how capable it is.

Check the live value any time:

```bash
curl -s https://rnitmac.faceify.in/api/v0/models
```

Look at `loaded_context_length`, not `max_context_length`. It needs to be **at least 32k**;
64k+ is comfortable. This changes whenever someone reloads a model on the Mac, so if Claude
Code suddenly starts failing with a 500, check this first.

## The Cloudflare problem

`rnitmac.faceify.in` resolves only to Cloudflare IPs, and Cloudflare enforces a hard
**120-second origin timeout** (error 524). That's the real bottleneck — not the Mac.

Measured on the Mac itself, both models are fast:

| Prompt size | gemma-4-26b-a4b | qwen3.6-27b |
|---|---|---|
| 2k tokens | 4.4s | 12.8s |
| 8k tokens | 3.3s | 16.4s |
| 16k tokens | 0.2s (cached) | 22.6s |

So neither model is slow enough to explain a 524 on prefill alone. Qwen fails because it's
a reasoning model: it generates a long chain of thought, and the total turn exceeds
Cloudflare's 120s ceiling. Gemma finishes inside it.

**Going direct over the office LAN removes the ceiling entirely** — no Cloudflare, no 120s
cap, and qwen becomes usable.

## What the Mac's owner needs to change

Two things, both on the Mac:

**1. Load the model with a big context.** In LM Studio, load `google/gemma-4-26b-a4b` and set
**Context Length to 65536** (or higher) in the load panel before loading. Or from the CLI:

```bash
lms load google/gemma-4-26b-a4b --context-length 65536
```

Without this, Claude Code fails instantly with a 500 — its 25.5k-token prompt doesn't fit.

**2. Serve on the local network**, so the laptop can skip the Cloudflare tunnel:

```bash
ipconfig getifaddr en0        # Wi-Fi address
ipconfig getifaddr en1        # Ethernet, if wired
lms server start --port 1234
lms server status
```

In the LM Studio app: **Developer → Server → enable "Serve on Local Network"**.

Then from the laptop:

```powershell
.\rnit-claude.ps1 -Base "http://<that-ip>:1234" -Model "qwen/qwen3.6-27b"
```

If that IP works, put it in your profile so you don't retype it:

```powershell
$env:RNIT_BASE = "http://<that-ip>:1234"
```

## Alternatives

Claude Code already works here, so there's little reason to switch. If you want to
compare: [OpenCode](https://github.com/sst/opencode) (largest open harness, 75+ providers),
[Cline](https://github.com/cline/cline) (native LM Studio support),
[Aider](https://github.com/Aider-AI/aider) (git-native), [Goose](https://github.com/block/goose).

The `claude-code-proxy` repos you'll find on GitHub translate Anthropic ↔ OpenAI formats.
**You don't need them** — the Mac speaks Anthropic natively.
