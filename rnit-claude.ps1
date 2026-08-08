# ============================================================
#  rnit-claude.ps1 - run Claude Code against the office Mac Studio
#
#  LM Studio (0.4.1+) serves Anthropic's Messages API natively at
#  /v1/messages, so Claude Code talks to it directly. No proxy.
#
#  Usage:
#     .\rnit-claude.ps1                          # interactive
#     .\rnit-claude.ps1 -Model gemma-4-12b-it
#     .\rnit-claude.ps1 -P "explain this repo"
#     .\rnit-claude.ps1 -Base http://192.168.1.50:1234   # LAN, no CF timeout
#
#  Env vars are set for THIS PROCESS ONLY, so your normal `claude`
#  (on Anthropic) keeps working in every other terminal.
#
#  ASCII only on purpose: PowerShell 5.1 reads a BOM-less UTF-8 file
#  as ANSI and mangles non-ASCII characters into parse errors.
# ============================================================

param(
  [string]$Base  = $env:RNIT_BASE,
  [string]$Model = "google/gemma-4-26b-a4b",
  [string]$P     = "",
  [Parameter(ValueFromRemainingArguments = $true)] $Rest
)

if (-not $Base) { $Base = "https://rnitmac.faceify.in" }

# ANTHROPIC_API_KEY must be absent, or Claude Code prefers it over the
# token below and tries to reach Anthropic instead of the Mac.
Remove-Item Env:\ANTHROPIC_API_KEY -ErrorAction SilentlyContinue

$env:ANTHROPIC_BASE_URL   = $Base
$env:ANTHROPIC_AUTH_TOKEN = "lmstudio"

# Keep the small/background model on the same server; otherwise Claude Code
# reaches for a Haiku it cannot authenticate to.
$env:ANTHROPIC_SMALL_FAST_MODEL = $Model

Write-Host "-> $Base   model: $Model" -ForegroundColor DarkGray

# Warn early if the box is asleep, rather than failing minutes in.
try {
  $null = Invoke-RestMethod -Uri "$Base/v1/models" -TimeoutSec 10 -ErrorAction Stop
} catch {
  Write-Host "! Cannot reach $Base - is the Mac Studio awake?" -ForegroundColor Yellow
}

# NB: $args is a reserved automatic variable in PowerShell - use our own name.
$cliArgs = @("--model", $Model)
if ($P)    { $cliArgs += @("-p", $P) }
if ($Rest) { $cliArgs += $Rest }

& claude @cliArgs
