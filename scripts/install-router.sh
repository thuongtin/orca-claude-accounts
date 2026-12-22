#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="${0:A:h}"
REPO_ROOT="${SCRIPT_DIR:h}"
TARGET_DIR="${ORCA_CLAUDE_ROUTER_DIR:-$HOME/.orca/claude-router-bin}"

mkdir -p "$TARGET_DIR"
chmod 755 "$TARGET_DIR"

install -m 755 "$REPO_ROOT/bin/claude-router-wrapper.zsh" "$TARGET_DIR/claude"
install -m 644 "$REPO_ROOT/lib/router-resolve.mjs" "$TARGET_DIR/router-resolve.mjs"

print "Installed router wrapper to $TARGET_DIR/claude"
print "Installed router resolver to $TARGET_DIR/router-resolve.mjs"
