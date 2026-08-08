@echo off
REM ============================================================
REM  rnit-claude.cmd - run Claude Code against the office Mac Studio
REM
REM  A .cmd file, not .ps1, so PowerShell's execution policy does not
REM  block it and you don't have to change any security setting.
REM
REM  Usage (from PowerShell or cmd):
REM     .\rnit-claude.cmd                        interactive
REM     .\rnit-claude.cmd -p "explain this repo" one-shot
REM
REM  Override model / server without editing this file:
REM     PowerShell:  $env:RNIT_MODEL="qwen/qwen3.6-27b"; .\rnit-claude.cmd
REM     cmd:         set RNIT_MODEL=qwen/qwen3.6-27b && .\rnit-claude.cmd
REM
REM  setlocal keeps every change below inside this one process, so your
REM  normal `claude` (on Anthropic) is unaffected in other terminals.
REM ============================================================
setlocal

if "%RNIT_BASE%"==""  set "RNIT_BASE=https://rnitmac.faceify.in"
if "%RNIT_MODEL%"=="" set "RNIT_MODEL=google/gemma-4-26b-a4b"

REM ANTHROPIC_API_KEY must be empty, or Claude Code prefers it over the
REM token below and calls Anthropic instead of the Mac.
set "ANTHROPIC_API_KEY="
set "ANTHROPIC_BASE_URL=%RNIT_BASE%"
set "ANTHROPIC_AUTH_TOKEN=lmstudio"

REM Keep background/small-model calls on the same server, otherwise Claude
REM Code reaches for a Haiku it cannot authenticate to.
set "ANTHROPIC_SMALL_FAST_MODEL=%RNIT_MODEL%"

echo [rnit] server: %RNIT_BASE%
echo [rnit] model : %RNIT_MODEL%
echo.

claude --model %RNIT_MODEL% %*

endlocal
