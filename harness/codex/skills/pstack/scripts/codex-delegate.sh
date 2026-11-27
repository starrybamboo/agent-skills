#!/usr/bin/env bash
set -uo pipefail

usage() {
  cat >&2 <<'EOF'
Usage:
  codex-delegate.sh run    -w <workdir> -m <model> [-e <effort>] -b <brief-file> -o <report-file> [-l <log-file>] [-- <extra-codex-args>...]
  codex-delegate.sh review -w <workdir> -m <model> [-e <effort>] -b <brief-file> -o <report-file> -g <gate-cmd> [-l <log-file>] [-- <extra-codex-args>...]
  codex-delegate.sh resume -w <workdir> -m <model> [-e <effort>] -s <session-id> -o <report-file> [-p <prompt> | -b <brief-file>] [-l <log-file>]

Enforces independent cross-model delegation invariants:
  - Refuses nested recursive delegation when CODEX_DELEGATED_SUBPROCESS=1
  - Requires an explicit -m <model> so runs never silently fall back to config.toml default
  - Separates read-only independent review (`review`) from execution (`run`):
      * Blocks review briefs or `--sandbox read-only` smuggled through `run`
      * Runs `-g <gate-cmd>` inside <workdir> before invoking the reviewer so unfinished/red states never reach external review
      * Locks each parent thread (`CODEX_THREAD_ID`) + repo to ONE review snapshot (multi-model panel on the exact same Git snapshot is allowed; ping-ponging after code edits or repeating the same model is refused, while interrupted runs with non-zero exit can still `resume`)
  - Appends 127.0.0.1,localhost,::1 to NO_PROXY/no_proxy without overwriting existing rules
  - Strips hardcoded /mise/installs/ from PATH and prepends mise shims so repo .nvmrc is respected
  - Runs full local environment (--dangerously-bypass-approvals-and-sandbox --skip-git-repo-check)
  - Captures session id (<report>.sid), log (<report>.log), exit code (<report>.exit), and propagates exit status
EOF
  exit 2
}

is_review_brief() {
  local file="$1"
  grep -Eiq 'minimal-design-gate|Read-Only[[:space:]].*Review|Independent[[:space:]].*Review|^Read-only task\.[[:space:]]*Do not edit files\.' "$file"
}

has_readonly_sandbox_arg() {
  local prev="" arg
  for arg in "$@"; do
    if [[ "$prev" == "-s" || "$prev" == "--sandbox" ]]; then
      [[ "$arg" == "read-only" ]] && return 0
    fi
    case "$arg" in
      -s=read-only|--sandbox=read-only) return 0 ;;
    esac
    prev="$arg"
  done
  return 1
}

compute_repo_snapshot() {
  local dir="$1"
  if git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local root head tracked untracked
    root="$(git -C "$dir" rev-parse --show-toplevel)"
    head="$(git -C "$root" rev-parse --verify HEAD 2>/dev/null || printf 'NO_HEAD')"
    tracked="$(git -C "$root" diff HEAD --binary 2>/dev/null | shasum -a 256 | awk '{print $1}')"
    untracked="$(git -C "$root" ls-files --others --exclude-standard -z 2>/dev/null | tr '\0' '\n' | grep -Ev '^(\.tmp|\.scratch)(/|$)' | shasum -a 256 | awk '{print $1}')"
    printf '%s:%s:%s' "$head" "$tracked" "$untracked"
  else
    printf 'non-git:%s' "$(cd "$dir" && pwd -P)"
  fi
}

repo_identity_key() {
  local dir="$1"
  local target
  if git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    target="$(git -C "$dir" rev-parse --show-toplevel)"
  else
    target="$(cd "$dir" && pwd -P)"
  fi
  printf '%s' "$target" | shasum -a 256 | awk '{print substr($1,1,16)}'
}

sanitize_token() {
  printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'
}

main() {
  if [[ "${CODEX_DELEGATED_SUBPROCESS:-0}" == "1" ]]; then
    echo "codex-delegate.sh: refused nested delegation (CODEX_DELEGATED_SUBPROCESS=1). Execute the task directly in this worker." >&2
    exit 2
  fi

  local subcmd="${1:-}"
  [[ "$subcmd" == "run" || "$subcmd" == "review" || "$subcmd" == "resume" ]] || usage
  shift

  local workdir="" model="" effort="xhigh" brief="" report="" logfile="" sid="" prompt="" gate_cmd=""
  local extra_args=()

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -w|--workdir) workdir="${2:-}"; shift 2 ;;
      -m|--model)   model="${2:-}"; shift 2 ;;
      -e|--effort)  effort="${2:-}"; shift 2 ;;
      -b|--brief)   brief="${2:-}"; shift 2 ;;
      -o|--output)  report="${2:-}"; shift 2 ;;
      -l|--log)     logfile="${2:-}"; shift 2 ;;
      -s|--session) sid="${2:-}"; shift 2 ;;
      -p|--prompt)  prompt="${2:-}"; shift 2 ;;
      -g|--gate-cmd) gate_cmd="${2:-}"; shift 2 ;;
      --)           shift; extra_args=("$@"); break ;;
      -h|--help)    usage ;;
      *)            echo "Unknown option: $1" >&2; usage ;;
    esac
  done

  [[ -n "$workdir" && -d "$workdir" ]] || { echo "codex-delegate.sh: valid -w <workdir> is required" >&2; exit 2; }
  [[ -n "$model" ]] || { echo "codex-delegate.sh: explicit -m <model> is required" >&2; exit 2; }
  [[ -n "$report" ]] || { echo "codex-delegate.sh: -o <report-file> is required" >&2; exit 2; }

  mkdir -p "$(dirname "$report")"
  [[ -n "$logfile" ]] || logfile="${report%.md}.log"
  mkdir -p "$(dirname "$logfile")"
  local sidfile="${report%.md}.sid"
  local exitfile="${report%.md}.exit"
  rm -f "$exitfile"

  if [[ -d "$HOME/.local/share/mise/shims" ]]; then
    local clean_path
    clean_path="$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '/mise/installs/' | paste -sd ':' -)"
    export PATH="$HOME/.local/share/mise/shims:${clean_path}"
  fi

  local loopback="localhost,127.0.0.1,::1"
  export NO_PROXY="${NO_PROXY:+${NO_PROXY},}${loopback}"
  export no_proxy="${no_proxy:+${no_proxy},}${loopback}"

  local state_root="${CODEX_DELEGATE_STATE_DIR:-${CODEX_HOME:-$HOME/.codex}/state/delegate-reviews}"
  local thread_key
  thread_key="$(sanitize_token "${CODEX_THREAD_ID:-${CODEX_SESSION_ID:-manual}}")"
  local repo_key
  repo_key="$(repo_identity_key "$workdir")"
  local review_dir="${state_root}/${thread_key}__${repo_key}"
  local snapshot_file="${review_dir}/snapshot"
  local model_key
  model_key="$(sanitize_token "$model")"

  if [[ "$subcmd" == "run" ]]; then
    [[ -n "$brief" && -f "$brief" ]] || { echo "codex-delegate.sh: existing -b <brief-file> is required for run" >&2; exit 2; }
    if has_readonly_sandbox_arg ${extra_args[@]+"${extra_args[@]}"} || is_review_brief "$brief"; then
      cat >&2 <<'EOF'
codex-delegate.sh: refused read-only / independent review brief under `run`.
Use `codex-delegate.sh review -g "<static-and-test-gate-cmd>" ...` once all planned changes are complete and local gates are green.
EOF
      exit 2
    fi
  fi

  local current_snapshot=""
  if [[ "$subcmd" == "review" ]]; then
    [[ -n "$brief" && -f "$brief" ]] || { echo "codex-delegate.sh: existing -b <brief-file> is required for review" >&2; exit 2; }
    [[ -n "$gate_cmd" ]] || {
      echo "codex-delegate.sh: -g <gate-cmd> is required for review (prove static/test gates pass before invoking external review)." >&2
      exit 2
    }
    if git -C "$workdir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      if [[ -n "$(git -C "$workdir" diff --name-only --diff-filter=U 2>/dev/null)" ]]; then
        echo "codex-delegate.sh: refused review while unresolved git merge conflicts exist in $workdir." >&2
        exit 2
      fi
    fi

    current_snapshot="$(compute_repo_snapshot "$workdir")"
    if [[ -f "$snapshot_file" ]]; then
      local locked_snapshot
      locked_snapshot="$(cat "$snapshot_file")"
      if [[ "$locked_snapshot" != "$current_snapshot" ]]; then
        cat >&2 <<EOF
codex-delegate.sh: refused review ping-pong in thread '${thread_key}'.
An external review already completed on an earlier code snapshot in this thread (${review_dir}).
Finish applying valid fixes, run your local static/test gates, and close out without re-running external review.
EOF
        exit 2
      fi
      if [[ -f "${review_dir}/done.${model_key}" ]]; then
        cat >&2 <<EOF
codex-delegate.sh: refused duplicate review for model '${model}' on the same snapshot in thread '${thread_key}'.
Previous report: $(cat "${review_dir}/done.${model_key}")
EOF
        exit 2
      fi
    fi

    local gate_log="${report%.md}.gate.log"
    if ! (cd "$workdir" && bash -lc "$gate_cmd") >"$gate_log" 2>&1; then
      local gate_code=$?
      cat >&2 <<EOF
codex-delegate.sh: pre-review gate command failed (exit ${gate_code}): ${gate_cmd}
Fix all gate failures before requesting independent review. Gate output (${gate_log}):
EOF
      tail -n 40 "$gate_log" >&2 || true
      exit 2
    fi
    current_snapshot="$(compute_repo_snapshot "$workdir")"
  fi

  if [[ "$subcmd" == "resume" ]]; then
    [[ -n "$sid" ]] || { echo "codex-delegate.sh: -s <session-id> is required for resume" >&2; exit 2; }
    local clean_sid
    clean_sid="$(sanitize_token "$sid")"
    if [[ -f "${state_root}/completed-review-sessions/${clean_sid}" ]]; then
      cat >&2 <<EOF
codex-delegate.sh: refused to resume already-completed review session '${sid}' (anti-ping-pong lock).
Previous report: $(cat "${state_root}/completed-review-sessions/${clean_sid}")
EOF
      exit 2
    fi
  fi

  export CODEX_DELEGATED_SUBPROCESS=1

  local codex_bin="${CODEX_BIN_OVERRIDE:-${CODEX_HOME:-$HOME/.codex}/bin/codex}"
  if [[ ! -x "$codex_bin" ]]; then
    if [[ -x "$HOME/.local/bin/codex" ]]; then
      codex_bin="$HOME/.local/bin/codex"
    else
      codex_bin="codex"
    fi
  fi

  local preamble="Execution boundary: you are an isolated delegated subprocess (CODEX_DELEGATED_SUBPROCESS=1). Complete the brief below directly; never spawn nested delegates or invoke codex-delegate.sh or codex exec."
  local code=0

  if [[ "$subcmd" == "run" ]]; then
    {
      printf '%s\n\n' "$preamble"
      cat "$brief"
    } | "$codex_bin" exec \
      -C "$workdir" \
      -m "$model" \
      -c "model_reasoning_effort=\"${effort}\"" \
      --dangerously-bypass-approvals-and-sandbox \
      --skip-git-repo-check \
      -o "$report" \
      ${extra_args[@]+"${extra_args[@]}"} \
      - >"$logfile" 2>&1
    code=$?
    local parsed_sid
    parsed_sid="$(sed -n 's/^session id: *\([^[:space:]]*\).*$/\1/p' "$logfile" | head -n 1)"
    [[ -n "$parsed_sid" ]] && printf '%s\n' "$parsed_sid" >"$sidfile"
  elif [[ "$subcmd" == "review" ]]; then
    local review_preamble="${preamble}
Read-only review boundary: do not modify, create, or delete repository files or Git state."
    {
      printf '%s\n\n' "$review_preamble"
      cat "$brief"
    } | "$codex_bin" exec \
      -C "$workdir" \
      -m "$model" \
      -c "model_reasoning_effort=\"${effort}\"" \
      --sandbox read-only \
      --skip-git-repo-check \
      -o "$report" \
      ${extra_args[@]+"${extra_args[@]}"} \
      - >"$logfile" 2>&1
    code=$?
    local parsed_sid
    parsed_sid="$(sed -n 's/^session id: *\([^[:space:]]*\).*$/\1/p' "$logfile" | head -n 1)"
    if [[ -n "$parsed_sid" ]]; then
      printf '%s\n' "$parsed_sid" >"$sidfile"
      mkdir -p "${state_root}/pending-review-sessions"
      printf '%s\n%s\n%s\n' "$review_dir" "$model_key" "$current_snapshot" >"${state_root}/pending-review-sessions/$(sanitize_token "$parsed_sid")"
    fi
    if [[ "$code" -eq 0 && -s "$report" ]]; then
      mkdir -p "$review_dir" "${state_root}/completed-review-sessions"
      [[ -f "$snapshot_file" ]] || printf '%s\n' "$current_snapshot" >"$snapshot_file"
      printf '%s\n' "$report" >"${review_dir}/done.${model_key}"
      if [[ -n "${parsed_sid:-}" ]]; then
        local clean_sid
        clean_sid="$(sanitize_token "$parsed_sid")"
        printf '%s\n' "$report" >"${state_root}/completed-review-sessions/${clean_sid}"
        rm -f "${state_root}/pending-review-sessions/${clean_sid}"
      fi
    fi
  else
    if [[ -n "$brief" ]]; then
      [[ -f "$brief" ]] || { echo "codex-delegate.sh: brief file not found: $brief" >&2; exit 2; }
      prompt="$(cat "$brief")"
    elif [[ -z "$prompt" ]]; then
      prompt="Continue from interruption: inspect git status, existing changes, and progress, then finish remaining acceptance criteria."
    fi
    local clean_sid
    clean_sid="$(sanitize_token "$sid")"
    local pending_meta="${state_root}/pending-review-sessions/${clean_sid}"
    local resume_sandbox_args=(--dangerously-bypass-approvals-and-sandbox)
    if [[ -f "$pending_meta" ]]; then
      resume_sandbox_args=(--sandbox read-only)
    fi
    (
      cd "$workdir" && \
      printf '%s\n\n%s\n' "$preamble" "$prompt" | "$codex_bin" exec resume "$sid" \
        -m "$model" \
        -c "model_reasoning_effort=\"${effort}\"" \
        "${resume_sandbox_args[@]}" \
        --skip-git-repo-check \
        -o "$report" \
        -
    ) >>"$logfile" 2>&1
    code=$?
    if [[ -f "$pending_meta" && "$code" -eq 0 && -s "$report" ]]; then
      local p_dir p_model p_snap
      p_dir="$(sed -n '1p' "$pending_meta")"
      p_model="$(sed -n '2p' "$pending_meta")"
      p_snap="$(sed -n '3p' "$pending_meta")"
      mkdir -p "$p_dir" "${state_root}/completed-review-sessions"
      [[ -f "${p_dir}/snapshot" ]] || printf '%s\n' "$p_snap" >"${p_dir}/snapshot"
      printf '%s\n' "$report" >"${p_dir}/done.${p_model}"
      printf '%s\n' "$report" >"${state_root}/completed-review-sessions/${clean_sid}"
      rm -f "$pending_meta"
    fi
  fi

  printf '%s\n' "$code" >"$exitfile"
  return "$code"
}

main "$@"
exit $?
