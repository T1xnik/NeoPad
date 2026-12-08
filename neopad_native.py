#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
NeoPad native window.

Runs the existing NeoPad HTTP server in a background thread and shows its UI
inside a GTK3 + WebKit2 window, so it behaves like a normal desktop app
instead of a browser tab. No pip packages are required — only the system
GTK/WebKit2GTK libraries.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import app as core  # noqa: E402


INSTALL_HINT = """\
Нативное окно NeoPad требует GTK3 + WebKit2GTK.

Установите пакет:
  Arch / CachyOS:   sudo pacman -S webkit2gtk-4.1
  Debian / Ubuntu:  sudo apt install gir1.2-webkit2-4.1
  Fedora:           sudo dnf install webkit2gtk4.1

Если установить нельзя, запустите NeoPad в браузере:
  ./neopad.sh --browser
"""


def show_error(message: str) -> None:
    """Report a fatal error; use a GUI dialog when no terminal is attached."""
    print(message, file=sys.stderr)
    if sys.stderr.isatty():
        return
    for cmd in (
        ["zenity", "--error", "--title=NeoPad", "--no-wrap", "--text=" + message],
        ["kdialog", "--title", "NeoPad", "--error", message],
        ["notify-send", "-u", "critical", "NeoPad", message],
        ["xmessage", "-center", "NeoPad: " + message],
    ):
        if not shutil.which(cmd[0]):
            continue
        try:
            subprocess.run(cmd, check=False)
            return
        except OSError:
            continue


def load_gtk_webkit():
    """Import Gtk/WebKit2, returning (modules, error_message)."""
    try:
        import gi
    except ImportError:
        return None, "Python-биндинги GTK не найдены (python-gobject).\n\n" + INSTALL_HINT

    webkit_version = None
    for version in ("4.1", "4.0"):
        try:
            gi.require_version("WebKit2", version)
            webkit_version = version
            break
        except ValueError:
            continue
    if webkit_version is None:
        return None, "WebKit2GTK не найден.\n\n" + INSTALL_HINT

    try:
        gi.require_version("Gdk", "3.0")
        gi.require_version("Gtk", "3.0")
        from gi.repository import Gdk, Gtk, WebKit2
    except (ImportError, ValueError) as exc:
        return None, f"Не удалось загрузить GTK: {exc}\n\n" + INSTALL_HINT

    return (Gdk, Gtk, WebKit2), None


def main() -> int:
    parser = argparse.ArgumentParser(description="NeoPad — native desktop window")
    parser.add_argument("--port", type=int, default=7777)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--devtools", action="store_true",
                        help="разрешить инспектор WebKit (Ctrl+Shift+I)")
    parser.add_argument("--no-browser", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    loaded, error = load_gtk_webkit()
    if error:
        show_error(error)
        return 2
    Gdk, Gtk, WebKit2 = loaded

    server, url = core.create_server(args.host, args.port)

    if server is not None:
        core.print_banner(url)

        def serve() -> None:
            try:
                server.serve_forever()
            finally:
                # Quit the GTK loop if the server was stopped from the UI
                # (command palette → Quit NeoPad).
                from gi.repository import GLib
                GLib.idle_add(Gtk.main_quit)

        threading.Thread(target=serve, daemon=True).start()
        threading.Thread(target=core.watchdog, args=(server,), daemon=True).start()
    else:
        print(f"NeoPad уже запущен: {url}")

    # Taskbar / window-manager identity.
    from gi.repository import GLib
    GLib.set_prgname("neopad")
    GLib.set_application_name("NeoPad")

    settings = Gtk.Settings.get_default()
    if settings is not None:
        settings.set_property("gtk-application-prefer-dark-theme", True)

    window = Gtk.Window()
    window.set_title("NeoPad")
    window.set_default_size(1500, 940)
    window.set_position(Gtk.WindowPosition.CENTER)
    window.set_icon_name("utilities-text-editor")

    web = WebKit2.WebView()
    web_settings = web.get_settings()
    # Keep the editor rendering crisp and allow the WebKit inspector on demand.
    for prop, value in (
        ("enable-developer-extras", bool(args.devtools)),
        ("enable-smooth-scrolling", True),
        ("enable-webgl", True),
    ):
        try:
            web_settings.set_property(prop, value)
        except (TypeError, ValueError):
            pass
    web.load_uri(url)
    window.add(web)

    def on_key(_widget, event) -> bool:
        if event.keyval == Gdk.KEY_F11:
            if window.is_maximized():
                window.unmaximize()
            else:
                window.maximize()
            return True
        return False

    window.connect("key-press-event", on_key)

    shutting_down = False

    def on_destroy(*_args) -> None:
        nonlocal shutting_down
        if shutting_down:
            return
        shutting_down = True
        if server is not None:
            threading.Thread(target=server.shutdown, daemon=True).start()
        Gtk.main_quit()

    window.connect("destroy", on_destroy)
    window.show_all()

    try:
        Gtk.main()
    finally:
        if server is not None:
            try:
                server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
