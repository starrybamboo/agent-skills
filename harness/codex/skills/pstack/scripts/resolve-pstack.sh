#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if command -v python3 >/dev/null 2>&1; then
  exec python3 -X utf8 "$SCRIPT_DIR/resolve-pstack.py"
fi
exec python -X utf8 "$SCRIPT_DIR/resolve-pstack.py"
