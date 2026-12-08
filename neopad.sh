#!/usr/bin/env bash
# NeoPad launcher for Linux.
# Desktop launches have no terminal. When started from a terminal this script
# detaches and returns the prompt, unless --foreground is given.
set -euo pipefail

# Resolve symlinks (the `neopad` command is a symlink in ~/.local/bin).
SOURCE="${BASH_SOURCE[0]}"
while [[ -L "$SOURCE" ]]; do
  DIR="$(cd -P -- "$(dirname -- "$SOURCE")" && pwd)"
  SOURCE="$(readlink -- "$SOURCE")"
  [[ "$SOURCE" == /* ]] || SOURCE="$DIR/$SOURCE"
done
HERE="$(cd -P -- "$(dirname -- "$SOURCE")" && pwd)"

PYTHON="${PYTHON:-}"
if [[ -z "$PYTHON" ]]; then
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1 &&
       "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
      PYTHON="$candidate"
      break
    fi
  done
fi

if [[ -z "$PYTHON" ]]; then
  echo "NeoPad: нужен Python 3.9+ (установите его или задайте PYTHON=/path/to/python)." >&2
  exit 1
fi

cd "$HERE"

FOREGROUND=0
MODE=native
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --foreground|--console) FOREGROUND=1 ;;
    --browser) MODE=browser ;;
    *) ARGS+=("$arg") ;;
  esac
done
[[ "${NEOPAD_WINDOW:-}" == "browser" ]] && MODE=browser

run_foreground() {
  if [[ "$MODE" == "browser" ]]; then
    exec "$PYTHON" app.py "${ARGS[@]}"
  fi
  exec "$PYTHON" neopad_native.py "${ARGS[@]}"
}

if [[ $FOREGROUND -eq 1 ]]; then
  run_foreground
fi

# If WebKit is unavailable, stay in the foreground so the error is visible.
if [[ "$MODE" == "native" ]] && ! "$PYTHON" - <<'PY' >/dev/null 2>&1
import gi
for version in ("4.1", "4.0"):
    try:
        gi.require_version("WebKit2", version)
        break
    except ValueError:
        continue
else:
    raise SystemExit(1)
PY
then
  run_foreground
fi

# Started from a terminal: detach, redirect logs to a file, return the prompt.
if [[ -t 0 || -t 1 || -t 2 ]]; then
  logdir="${XDG_STATE_HOME:-$HOME/.local/state}/neopad"
  mkdir -p "$logdir"
  logfile="$logdir/neopad.log"
  if command -v setsid >/dev/null 2>&1; then
    setsid "$HERE/neopad.sh" --foreground "$@" >>"$logfile" 2>&1 </dev/null &
  else
    nohup "$HERE/neopad.sh" --foreground "$@" >>"$logfile" 2>&1 </dev/null &
  fi
  disown 2>/dev/null || true
  echo "NeoPad запущен. Лог: $logfile"
  exit 0
fi

run_foreground
