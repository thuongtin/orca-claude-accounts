#!/bin/zsh
# Transparent exec wrapper for Claude Code that pins Orca bots and project
# folders to configured accounts via `--settings <0600-file>` while preserving PID, signals, and
# inherited file descriptors (such as Orca's --cli-input-fd7).
setopt NO_NOMATCH

ROOT_HOME="${CLAUDE_ACCOUNTS_ROOT:-$HOME}"
REAL_CLAUDE="${ORCA_CLAUDE_REAL_BIN:-$HOME/.local/bin/claude}"
SELF_DIR="${0:A:h}"
SELF_PATH="${0:A}"
RESOLVER="${ORCA_CLAUDE_ROUTER_RESOLVER:-$SELF_DIR/router-resolve.mjs}"

if [[ ! -x "$REAL_CLAUDE" ]]; then
  print -u2 "claude-router: real claude binary not found or not executable: $REAL_CLAUDE"
  exit 127
fi

REAL_PATH="${REAL_CLAUDE:A}"
if [[ "$REAL_PATH" == "$SELF_PATH" ]]; then
  print -u2 "claude-router: recursion detected (ORCA_CLAUDE_REAL_BIN resolves to wrapper)"
  exit 127
fi

# Fast bypass paths before checking bindings or spawning Node.
if [[ "${ORCA_CLAUDE_ROUTER_BYPASS:-}" == "1" ]]; then
  exec "$REAL_CLAUDE" "$@"
fi

if (( $# > 0 )); then
  case "$1" in
    --version|-v|--help|-h|update|upgrade|setup-token|auth|login|logout|doctor|install|mcp|plugin|config|migrate-installer)
      exec "$REAL_CLAUDE" "$@"
      ;;
  esac
fi

CONFIG_DIR="$ROOT_HOME/.config/orca-claude-accounts"
BINDINGS_FILE="$CONFIG_DIR/bot-bindings.json"
# Exists only while at least one project folder is pinned.
PROJECTS_FILE="$CONFIG_DIR/project-bindings.json"
if [[ ( ! -f "$BINDINGS_FILE" && ! -f "$PROJECTS_FILE" ) || ! -r "$RESOLVER" ]]; then
  exec "$REAL_CLAUDE" "$@"
fi

# Only pay Node startup cost when a project is pinned, or for invocations inside
# ~/.orca/bots/ or carrying bot-linked-skills/.
may_be_pinned=0
if [[ -f "$PROJECTS_FILE" ]]; then
  may_be_pinned=1
fi
case "$PWD/" in
  "$ROOT_HOME/.orca/bots/"*)
    may_be_pinned=1
    ;;
esac

if (( ! may_be_pinned )); then
  for arg in "$@"; do
    [[ "$arg" == "--" ]] && break
    if [[ "$arg" == *"bot-linked-skills/"* ]]; then
      may_be_pinned=1
      break
    fi
  done
fi

if (( ! may_be_pinned )); then
  exec "$REAL_CLAUDE" "$@"
fi

NODE_BIN="/opt/homebrew/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  exec "$REAL_CLAUDE" "$@"
fi

MERGED_SETTINGS="$("$NODE_BIN" "$RESOLVER" --cwd "$PWD" -- "$@" 2>/dev/null || true)"
if [[ -z "$MERGED_SETTINGS" || ! -f "$MERGED_SETTINGS" ]]; then
  exec "$REAL_CLAUDE" "$@"
fi

typeset -a new_args
new_args=()
seen_double_dash=0
replaced_settings=0
skip_next=0

for arg in "$@"; do
  if (( skip_next )); then
    skip_next=0
    continue
  fi
  if (( seen_double_dash )); then
    new_args+=("$arg")
    continue
  fi
  if [[ "$arg" == "--" ]]; then
    if (( ! replaced_settings )); then
      new_args+=("--settings" "$MERGED_SETTINGS")
      replaced_settings=1
    fi
    seen_double_dash=1
    new_args+=("--")
    continue
  fi
  if [[ "$arg" == "--settings" ]]; then
    skip_next=1
    if (( ! replaced_settings )); then
      new_args+=("--settings" "$MERGED_SETTINGS")
      replaced_settings=1
    fi
    continue
  fi
  if [[ "$arg" == --settings=* ]]; then
    if (( ! replaced_settings )); then
      new_args+=("--settings" "$MERGED_SETTINGS")
      replaced_settings=1
    fi
    continue
  fi
  new_args+=("$arg")
done

if (( ! replaced_settings )); then
  new_args+=("--settings" "$MERGED_SETTINGS")
fi

exec "$REAL_CLAUDE" "${new_args[@]}"
