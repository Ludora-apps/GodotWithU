#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
GODOT_BIN="${GODOT_BIN:-}"

if [ -z "$GODOT_BIN" ]; then
  for candidate in \
    "$(command -v godot4 2>/dev/null || true)" \
    "$(command -v godot 2>/dev/null || true)" \
    "/Applications/Godot4.app/Contents/MacOS/Godot" \
    "/Applications/Godot.app/Contents/MacOS/Godot"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      ver="$("$candidate" --version 2>/dev/null || true)"
      if [[ "$ver" == 4.* ]]; then
        GODOT_BIN="$candidate"
        break
      fi
    fi
  done
fi

echo "==> 1. Running Node relay tests..."
node "$REPO_DIR/ws_server/test_relay.js"

if [ -n "$GODOT_BIN" ] && [ -x "$GODOT_BIN" ]; then
  ver="$("$GODOT_BIN" --version 2>/dev/null || true)"
  if [[ "$ver" != 4.* ]]; then
    echo "Skipping Godot headless tests: $GODOT_BIN is version '$ver' (Godot 4.4+ required)."
    exit 0
  fi
  echo "==> 2. Running Godot headless tests ($ver)..."
  "$GODOT_BIN" --headless --path "$REPO_DIR" --script "$REPO_DIR/tests/test_suite.gd"
else
  echo "Godot 4 binary not found (set GODOT_BIN=/path/to/godot4 to run headless GDScript tests)."
fi
