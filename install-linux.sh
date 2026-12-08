#!/usr/bin/env bash
# Installs a NeoPad entry into the applications menu and a `neopad` command.
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
chmod +x "$HERE/neopad.sh" "$HERE/neopad_native.py"

APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
BIN="${XDG_BIN_HOME:-$HOME/.local/bin}"
mkdir -p "$APPS" "$BIN"

sed "s|__NEOPAD_DIR__|$HERE|g" "$HERE/neopad.desktop" > "$APPS/neopad.desktop"
chmod +x "$APPS/neopad.desktop"

ln -sfn "$HERE/neopad.sh" "$BIN/neopad"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS" >/dev/null 2>&1 || true
fi

echo "NeoPad установлен:"
echo "  меню приложений: $APPS/neopad.desktop"
echo "  команда:         $BIN/neopad"
echo
if [[ ":$PATH:" != *":$BIN:"* ]]; then
  echo "Добавьте $BIN в PATH, чтобы запускать neopad из терминала."
  echo
fi

# Native window needs WebKit2GTK. It is a system package, so only report it.
if command -v python3 >/dev/null 2>&1 && ! python3 - <<'PY' >/dev/null 2>&1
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
  echo "Для нативного окна не хватает WebKit2GTK. Установите:"
  echo "  Arch / CachyOS:  sudo pacman -S webkit2gtk-4.1"
  echo "  Debian / Ubuntu: sudo apt install gir1.2-webkit2-4.1"
  echo "  Fedora:          sudo dnf install webkit2gtk4.1"
  echo
  echo "Пока можно запускать в браузере: neopad --browser"
fi
