#!/usr/bin/env bash
# Runs one non-Claude seat with full local access and no time limit.
# Resumes by session id when given and returns the seat's real exit code.
set -euo pipefail

if [[ $# -lt 5 || $# -gt 6 ]]; then
  echo 'Usage: codex-seat.sh <worktree> <model> <effort> <brief-file> <output-file> [<session-id>]' >&2
  exit 2
fi
worktree=$1 model=$2 effort=$3 brief=$4 output=$5

# A local gateway must not go through an HTTP proxy.
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="$NO_PROXY"

prompt=$(<"$brief")
cd "$worktree"
args=(exec)
if [[ $# -eq 6 ]]; then args+=(resume); fi
args+=(--skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -m "$model"
  -c "model_reasoning_effort=\"$effort\"")
if [[ $# -eq 6 ]]; then args+=("$6"); fi
set +e
codex "${args[@]}" "$prompt" </dev/null >"$output" 2>&1
code=$?
set -e
session=$(sed -nE 's/^session id: ([[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12})[[:space:]]*$/\1/p' "$output" | tail -n 1)
echo "$model exit=$code session=${session:-unknown}"
exit "$code"
