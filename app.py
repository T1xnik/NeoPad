#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
NeoPad — a tiny Neovim-inspired code editor for Python & C++.

Pure standard library. Starts a local HTTP server, serves the UI from ./static
and executes files inside ./workspace. No external Python dependencies.
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import pathlib
import re
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
WORKSPACE = os.path.join(ROOT, "workspace")
BUILD = os.path.join(ROOT, "build")
TOOLS = os.path.join(ROOT, "tools")
PROJECTS_FILE = os.path.join(ROOT, "projects.json")
HOME = os.path.expanduser("~")

# --------------------------------------------------------------------------- #
# projects
# --------------------------------------------------------------------------- #

ACTIVE_ROOT = WORKSPACE
_PROJECT_LOCK = threading.Lock()
_PROJECTS_LOADED = False
_PROJECTS: list[dict] = []

IGNORED_DIRS = {
    ".git", ".hg", ".svn", "build", "__pycache__", "node_modules",
    ".venv", "venv", "env", ".idea", ".vscode", "dist", ".mypy_cache",
    ".pytest_cache", ".ruff_cache", ".cache", "tools",
}

TEXT_EXTS = {
    ".py", ".pyw", ".cpp", ".cc", ".cxx", ".c++", ".c", ".h", ".hpp", ".hh",
    ".hxx", ".txt", ".md", ".markdown", ".json", ".js", ".mjs", ".cjs", ".ts",
    ".tsx", ".jsx", ".css", ".scss", ".sass", ".less", ".html", ".htm", ".xml",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".sh", ".bash", ".zsh",
    ".bat", ".cmd", ".ps1", ".rs", ".go", ".java", ".kt", ".kts", ".cs",
    ".csx", ".php", ".rb", ".lua", ".vue", ".svelte", ".sql", ".csv", ".log",
    ".gitignore", ".env", ".editorconfig", ".lock",
}

IS_WINDOWS = os.name == "nt"
CREATE_NO_WINDOW = 0x08000000 if IS_WINDOWS else 0
MAX_READ = 2 * 1024 * 1024
RUN_TIMEOUT = 15.0
COMPILE_TIMEOUT = 90.0

LAST_PING = time.time()
BYE_AT: float | None = None


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #

def ensure_std_streams() -> None:
    """pythonw.exe on Windows can start with stdout/stderr set to None."""
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass


def ensure_dirs() -> None:
    for d in (WORKSPACE, BUILD, STATIC, TOOLS):
        os.makedirs(d, exist_ok=True)
    load_projects()


def get_root() -> str:
    return ACTIVE_ROOT


def is_abs_path(path: str | None) -> bool:
    p = str(path or "")
    return bool(
        p.startswith("/")
        or p.startswith("\\\\")
        or re.match(r"^[A-Za-z]:[\\/]", p)
    )


def _norm_path(path: str) -> str:
    return os.path.abspath(os.path.expanduser(os.path.expandvars(path)))


def resolve_target(path: str | None) -> str:
    """Resolve a workspace-relative path or an absolute OS path."""
    raw = str(path or "").strip()
    if not raw:
        raise ValueError("Пустой путь")
    if is_abs_path(raw):
        return _norm_path(raw)
    return safe_path(raw)


def safe_path(rel: str | None) -> str:
    """Resolve a workspace-relative path, refusing escapes."""
    rel = (rel or "").replace("\\", "/").strip().lstrip("/")
    if not rel:
        raise ValueError("Пустой путь")
    root = os.path.abspath(get_root())
    p = os.path.abspath(os.path.join(root, rel))
    if os.path.commonpath([os.path.normcase(p), os.path.normcase(root)]) != os.path.normcase(root):
        raise ValueError("Путь вне проекта")
    return p


def rel_path(abs_path: str) -> str:
    root = os.path.abspath(get_root())
    try:
        if os.path.commonpath([
            os.path.normcase(os.path.abspath(abs_path)),
            os.path.normcase(root),
        ]) == os.path.normcase(root):
            return os.path.relpath(abs_path, root).replace("\\", "/")
    except (ValueError, OSError):
        pass
    return os.path.abspath(abs_path).replace("\\", "/")


def validate_name(name: str) -> str:
    name = (name or "").strip().replace("/", "").replace("\\", "")
    if not name or name in (".", ".."):
        raise ValueError("Некорректное имя файла")
    if re.search(r'[<>:"|?*\x00-\x1f]', name):
        raise ValueError("Имя содержит недопустимые символы")
    if name.endswith((" ", ".")):
        raise ValueError("Имя не может заканчиваться пробелом или точкой")
    return name


def unique_name(folder: str, base: str, ext: str) -> str:
    base = base or "untitled"
    candidate = f"{base}{ext}"
    i = 1
    while os.path.exists(os.path.join(folder, candidate)):
        candidate = f"{base}-{i}{ext}"
        i += 1
    return candidate


# --------------------------------------------------------------------------- #
# project registry
# --------------------------------------------------------------------------- #

def _project_entry(path: str) -> dict:
    path = _norm_path(path)
    return {"name": os.path.basename(path.rstrip("\\/")) or path, "path": path}


def _write_projects() -> None:
    data = {
        "active": ACTIVE_ROOT,
        "projects": [
            {"name": p["name"], "path": p["path"]}
            for p in _PROJECTS
            if os.path.isdir(p["path"])
        ],
    }
    try:
        with open(PROJECTS_FILE, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
    except OSError:
        pass


def load_projects() -> None:
    global ACTIVE_ROOT, _PROJECTS_LOADED
    with _PROJECT_LOCK:
        if _PROJECTS_LOADED:
            return
        _PROJECTS_LOADED = True
        if os.path.isdir(WORKSPACE):
            _PROJECTS.append(_project_entry(WORKSPACE))

        raw: dict = {}
        try:
            with open(PROJECTS_FILE, "r", encoding="utf-8") as fh:
                raw = json.load(fh) or {}
        except (OSError, ValueError):
            raw = {}

        for item in raw.get("projects") or []:
            try:
                path = _norm_path(str(item.get("path") or ""))
            except (OSError, ValueError):
                continue
            if not os.path.isdir(path):
                continue
            if any(os.path.normcase(p["path"]) == os.path.normcase(path) for p in _PROJECTS):
                continue
            _PROJECTS.append({"name": str(item.get("name") or _project_entry(path)["name"]), "path": path})

        candidate = _norm_path(str(raw.get("active") or "")) if raw.get("active") else ""
        if candidate and os.path.isdir(candidate):
            ACTIVE_ROOT = candidate
            if not any(os.path.normcase(p["path"]) == os.path.normcase(candidate) for p in _PROJECTS):
                _PROJECTS.append(_project_entry(candidate))
        else:
            ACTIVE_ROOT = WORKSPACE
        _write_projects()


def project_payload() -> dict:
    load_projects()
    with _PROJECT_LOCK:
        projects = [
            {**p, "active": os.path.normcase(p["path"]) == os.path.normcase(ACTIVE_ROOT)}
            for p in _PROJECTS
            if os.path.isdir(p["path"])
        ]
    return {"active": ACTIVE_ROOT, "projects": projects}


def register_project(path: str) -> dict:
    global ACTIVE_ROOT
    target = _norm_path(path)
    if not os.path.isdir(target):
        raise ValueError("Папка проекта не найдена")
    with _PROJECT_LOCK:
        if not any(os.path.normcase(p["path"]) == os.path.normcase(target) for p in _PROJECTS):
            _PROJECTS.append(_project_entry(target))
        ACTIVE_ROOT = target
        _write_projects()
    return project_payload()


def remove_project(path: str) -> dict:
    target = _norm_path(path)
    with _PROJECT_LOCK:
        if os.path.normcase(target) == os.path.normcase(ACTIVE_ROOT):
            raise ValueError("Нельзя убрать активный проект")
        _PROJECTS[:] = [
            p for p in _PROJECTS
            if os.path.normcase(p["path"]) != os.path.normcase(target)
        ]
        _write_projects()
    return project_payload()


def scan_workspace() -> dict:
    root = get_root()
    files: list[str] = []
    dirs: list[str] = []
    for cur, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in IGNORED_DIRS and not d.startswith(".")
        )
        rel_root = os.path.relpath(cur, root).replace("\\", "/")
        if rel_root != ".":
            dirs.append(rel_root)
        for f in sorted(filenames):
            if f.startswith("."):
                continue
            rel = f if rel_root == "." else f"{rel_root}/{f}"
            files.append(rel)
    return {"files": sorted(files), "dirs": sorted(dirs), "root": root}


# --------------------------------------------------------------------------- #
# filesystem browser
# --------------------------------------------------------------------------- #

def fs_roots() -> dict:
    roots: list[dict] = []
    seen: set[str] = set()

    def add(name: str, path: str, kind: str = "") -> None:
        if not path:
            return
        path = _norm_path(path)
        key = os.path.normcase(path)
        if key in seen or not os.path.isdir(path):
            return
        seen.add(key)
        roots.append({"name": name, "path": path.replace("\\", "/"), "kind": kind})

    add("Домашняя папка", HOME, "home")
    for name, sub in (
        ("Рабочий стол", "Desktop"),
        ("Документы", "Documents"),
        ("Загрузки", "Downloads"),
        ("Изображения", "Pictures"),
        ("Музыка", "Music"),
        ("Видео", "Videos"),
    ):
        add(name, os.path.join(HOME, sub), "place")
    add("Текущий проект", get_root(), "project")
    if os.path.normcase(get_root()) != os.path.normcase(WORKSPACE):
        add("Папка workspace", WORKSPACE, "project")

    if IS_WINDOWS:
        for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
            drive = f"{letter}:\\"
            if os.path.isdir(drive):
                add(f"Диск {letter}:", drive, "drive")
    else:
        add("Корень системы", "/", "drive")
        for base in (
            os.path.join("/run/media", os.path.basename(HOME)),
            os.path.join("/media", os.path.basename(HOME)),
            "/mnt",
        ):
            if not os.path.isdir(base):
                continue
            try:
                names = sorted(os.listdir(base))
            except OSError:
                names = []
            for name in names:
                add(name, os.path.join(base, name), "mount")

    return {"roots": roots, "home": HOME.replace("\\", "/"), "sep": os.sep}


def fs_list(path: str | None) -> dict:
    target = _norm_path(path or HOME)
    if not os.path.isdir(target):
        raise ValueError("Папка не найдена")
    try:
        names = os.listdir(target)
    except PermissionError:
        raise ValueError("Нет доступа к этой папке")
    except OSError as exc:
        raise ValueError(f"Не удалось прочитать папку: {exc}")

    entries: list[dict] = []
    for name in names:
        full = os.path.join(target, name)
        try:
            st = os.stat(full)
        except OSError:
            continue
        is_dir = os.path.isdir(full)
        if not is_dir and not os.path.isfile(full):
            continue
        ext = os.path.splitext(name)[1].lower()
        entries.append({
            "name": name,
            "path": full.replace("\\", "/"),
            "type": "dir" if is_dir else "file",
            "ext": ext,
            "size": 0 if is_dir else st.st_size,
            "mtime": st.st_mtime,
            "hidden": name.startswith("."),
            "text": is_dir or ext in TEXT_EXTS or not ext,
        })

    entries.sort(key=lambda e: (e["type"] != "dir", e["name"].lower()))
    normalized = target.replace("\\", "/")
    parent = os.path.dirname(target.rstrip("\\/"))
    if not parent or os.path.normcase(parent) == os.path.normcase(target):
        parent = None
    return {
        "path": normalized,
        "parent": parent.replace("\\", "/") if parent else None,
        "entries": entries,
        "sep": os.sep,
    }


# --------------------------------------------------------------------------- #
# git
# --------------------------------------------------------------------------- #

def git_available() -> str | None:
    return shutil.which("git")


def _git(args: list[str], cwd: str | None = None, timeout: float = 20.0) -> dict:
    exe = git_available()
    if not exe:
        raise ValueError("git не найден. Установите git и перезапустите NeoPad.")
    return _exec([exe, *args], cwd or get_root(), timeout)


def git_info() -> dict:
    root = get_root()
    exe = git_available()
    info: dict = {
        "available": bool(exe),
        "isRepo": False,
        "root": root.replace("\\", "/"),
        "branch": None,
        "branches": [],
        "dirty": False,
        "git": exe or "",
    }
    if not exe:
        return info
    check = _git(["rev-parse", "--is-inside-work-tree"], root, 6)
    if check["code"] != 0:
        return info
    info["isRepo"] = True
    toplevel = _git(["rev-parse", "--show-toplevel"], root, 6)
    if toplevel["code"] == 0 and toplevel["stdout"].strip():
        info["root"] = toplevel["stdout"].strip().replace("\\", "/")
    branch = _git(["branch", "--show-current"], root, 6)
    if branch["code"] == 0 and branch["stdout"].strip():
        info["branch"] = branch["stdout"].strip()
    else:
        legacy = _git(["rev-parse", "--abbrev-ref", "HEAD"], root, 6)
        if legacy["code"] == 0:
            info["branch"] = legacy["stdout"].strip() or None
    refs = _git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], root, 8)
    if refs["code"] == 0:
        info["branches"] = [line.strip() for line in refs["stdout"].splitlines() if line.strip()]
    if info["branch"] and info["branch"] not in info["branches"]:
        info["branches"].insert(0, info["branch"])
    status = _git(["status", "--porcelain"], root, 8)
    if status["code"] == 0:
        info["dirty"] = bool(status["stdout"].strip())
    return info


def _git_initial_commit(root: str) -> None:
    """A branch cannot really exist in git until the first commit."""
    head = _git(["rev-parse", "--verify", "HEAD"], root, 6)
    if head["code"] == 0:
        return
    _git([
        "-c", "user.name=NeoPad",
        "-c", "user.email=neopad@localhost",
        "commit", "--allow-empty", "--no-gpg-sign",
        "-m", "Initial commit",
    ], root, 20)


def git_init() -> dict:
    root = get_root()
    res = _git(["init"], root, 20)
    if res["code"] != 0:
        raise ValueError(res["stderr"].strip() or "git init завершился с ошибкой")
    _git_initial_commit(root)
    return git_info()


def git_create_branch(name: str, checkout: bool = True) -> dict:
    name = (name or "").strip()
    if not name:
        raise ValueError("Введите имя ветки")
    check = _git(["check-ref-format", "--branch", name], get_root(), 6)
    if check["code"] != 0:
        raise ValueError("Некорректное имя ветки")
    args = ["checkout", "-b", name] if checkout else ["branch", name]
    res = _git(args, get_root(), 20)
    if res["code"] != 0:
        raise ValueError(res["stderr"].strip() or "Не удалось создать ветку")
    return git_info()


def git_checkout(name: str) -> dict:
    name = (name or "").strip()
    if not name:
        raise ValueError("Не указана ветка")
    res = _git(["checkout", name], get_root(), 20)
    if res["code"] != 0:
        raise ValueError(res["stderr"].strip() or "Не удалось переключить ветку")
    return git_info()


def find_compiler(kind: str = "g++") -> str | None:
    """Find a compiler that can actually run on the current OS."""
    names = [kind, kind + ".exe"] if IS_WINDOWS else [kind]
    if not IS_WINDOWS:
        # Some distros ship only `c++` or a versioned g++.
        names += ["c++", "g++-14", "g++-13", "g++-12"] if kind == "g++" else [
            "gcc-14", "gcc-13", "gcc-12"
        ]
    candidates: list[str] = []

    if IS_WINDOWS:
        # Portable MinGW lives here; on Linux these are Windows PE binaries.
        for base in (
            os.path.join(TOOLS, "w64devkit", "bin"),
            os.path.join(TOOLS, "mingw64", "bin"),
            os.path.join(TOOLS, "mingw32", "bin"),
        ):
            for n in names:
                candidates.append(os.path.join(base, n))

    for n in names:
        found = shutil.which(n)
        if found:
            candidates.append(found)

    if IS_WINDOWS:
        candidates += [
            r"C:\msys64\mingw64\bin\g++.exe",
            r"C:\msys64\ucrt64\bin\g++.exe",
            r"C:\mingw64\bin\g++.exe",
            r"C:\MinGW\bin\g++.exe",
            r"C:\TDM-GCC-64\bin\g++.exe",
        ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return None


RUNNABLE_EXTS = {
    ".py", ".pyw",
    ".cpp", ".cc", ".cxx", ".c++", ".c",
    ".rs", ".cs", ".js", ".mjs", ".cjs",
    ".html", ".htm",
}


def resolve_run(rel: str) -> dict:
    path = resolve_target(rel)
    if not os.path.isfile(path):
        raise ValueError("Файл не найден")
    ext = os.path.splitext(path)[1].lower()
    if ext not in RUNNABLE_EXTS:
        raise ValueError(
            "Запуск поддерживает Python, C/C++, Rust, C#, JavaScript, "
            "а для HTML открывает предпросмотр в браузере."
        )
    return {"path": path, "ext": ext, "rel": rel_path(path)}


def _popen_env() -> dict:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    return env


TERMINAL_CANDIDATES = ("alacritty", "kitty", "foot", "wezterm", "xterm")


def source_wants_input(path: str, ext: str) -> bool:
    """True if the program reads from stdin (the Run panel has no stdin)."""
    try:
        with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
            src = fh.read(256 * 1024)
    except OSError:
        return False
    if ext in (".py", ".pyw"):
        return bool(re.search(r"(?<![\w])input\s*\(|sys\.stdin|raw_input", src))
    if ext in (".rs",):
        return bool(re.search(r"std::io|read_line|stdin\s*\(", src))
    if ext in (".cs",):
        return bool(re.search(r"Console\.(Read|ReadLine|ReadKey)", src))
    if ext in (".js", ".mjs", ".cjs"):
        return bool(re.search(r"readline|process\.stdin", src))
    return bool(
        re.search(r"(?<![\w])(std::)?cin(?![\w])|scanf|getchar|getline|stdin", src)
    )


def _terminal_argv(inner: str, title: str) -> list[str] | None:
    candidates = (os.environ.get("TERMINAL", ""), *TERMINAL_CANDIDATES)
    for name in candidates:
        if not name:
            continue
        exe = shutil.which(name)
        if not exe:
            continue
        base = os.path.basename(exe)
        if base == "wezterm":
            return [exe, "start", "--", "bash", "-lc", inner]
        if base == "xterm":
            return [exe, "-T", title, "-e", "bash", "-c", inner]
        return [exe, "--title", title, "-e", "bash", "-c", inner]
    return None


def _terminal_inner(cmd: list[str], cwd: str) -> str:
    line = " ".join(shlex.quote(part) for part in cmd)
    inner = f"cd {shlex.quote(cwd)} && {line}"
    inner += (
        "; __st=$?; echo; echo '──────────────────────────────────────────'; "
        "if [ $__st -eq 0 ]; then echo '✔ Готово (код 0)'; "
        "else echo \"✖ Код $__st\"; fi; echo; "
        "read -r -p 'Нажмите Enter, чтобы закрыть…' _"
    )
    return inner


def launch_terminal(cmd: list[str], cwd: str, title: str) -> dict:
    """Run cmd in a real terminal window so it can read keyboard input."""
    started = time.time()

    def result(**extra) -> dict:
        data = {
            "code": 0,
            "stdout": "",
            "stderr": "",
            "duration": int((time.time() - started) * 1000),
            "timedOut": False,
            "interactive": True,
        }
        data.update(extra)
        return data

    if IS_WINDOWS:
        line = "cd /d " + subprocess.list2cmdline([cwd]) + " && " + subprocess.list2cmdline(cmd)
        try:
            subprocess.Popen(
                ["cmd", "/c", "start", title, "cmd", "/k", line],
                creationflags=CREATE_NO_WINDOW,
            )
        except OSError as exc:
            return {
                "code": -1,
                "stdout": "",
                "stderr": f"Не удалось открыть терминал: {exc}",
                "duration": 0,
                "timedOut": False,
                "interactive": False,
            }
        return result()

    argv = _terminal_argv(_terminal_inner(cmd, cwd), title)
    if argv is None:
        return {
            "code": -1,
            "stdout": "",
            "stderr": (
                "Нужен эмулятор терминала для программ с вводом.\n"
                "Установите alacritty, kitty, foot или xterm "
                "(Arch/CachyOS: sudo pacman -S alacritty)."
            ),
            "duration": 0,
            "timedOut": False,
            "interactive": False,
        }
    try:
        subprocess.Popen(
            argv,
            cwd=cwd,
            env=_popen_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError as exc:
        return {
            "code": -1,
            "stdout": "",
            "stderr": f"Не удалось открыть терминал: {exc}",
            "duration": 0,
            "timedOut": False,
            "interactive": False,
        }
    return result()


def _exec(cmd: list[str], cwd: str, timeout: float) -> dict:
    started = time.time()
    # creationflags is Windows-only; passing it on POSIX is unnecessary.
    extra: dict = {"creationflags": CREATE_NO_WINDOW} if IS_WINDOWS else {}
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            env=_popen_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            **extra,
        )
        out = proc.stdout.decode("utf-8", "replace")
        err = proc.stderr.decode("utf-8", "replace")
        return {
            "code": proc.returncode,
            "stdout": out,
            "stderr": err,
            "duration": int((time.time() - started) * 1000),
            "timedOut": False,
        }
    except subprocess.TimeoutExpired as exc:
        out = (exc.stdout or b"").decode("utf-8", "replace")
        err = (exc.stderr or b"").decode("utf-8", "replace")
        return {
            "code": -1,
            "stdout": out,
            "stderr": err,
            "duration": int((time.time() - started) * 1000),
            "timedOut": True,
        }


def _missing_runtime(name: str, hint: str, command: str) -> dict:
    return {
        "code": -1,
        "stdout": "",
        "stderr": f"{name} не найден.\n\n{hint}",
        "duration": 0,
        "timedOut": False,
        "command": command,
        "stage": "compile",
        "compilerMissing": True,
    }


def _build_target(path: str) -> tuple[str, str]:
    os.makedirs(BUILD, exist_ok=True)
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", os.path.splitext(os.path.basename(path))[0])
    binary = f"{stem}.exe" if IS_WINDOWS else stem
    exe = os.path.join(BUILD, binary)
    return exe, os.path.relpath(exe, ROOT).replace("\\", "/")


def run_code(rel: str, args: list[str] | None = None) -> dict:
    info = resolve_run(rel)
    path, ext = info["path"], info["ext"]
    args = [a for a in (args or []) if isinstance(a, str)]
    cwd = os.path.dirname(path)
    display = rel

    # ---- Python ---------------------------------------------------------- #
    if ext in (".py", ".pyw"):
        cmd = [sys.executable, "-u", path, *args]
        if source_wants_input(path, ext):
            result = launch_terminal(cmd, cwd, f"NeoPad — {display}")
            result.update({"command": f"python {display}", "stage": "run"})
            return result
        result = _exec(cmd, cwd, RUN_TIMEOUT)
        result.update({"command": f"python {display}", "stage": "run"})
        return result

    # ---- JavaScript (Node.js) ------------------------------------------- #
    if ext in (".js", ".mjs", ".cjs"):
        node = shutil.which("node") or shutil.which("node.exe")
        if not node:
            return _missing_runtime(
                "Node.js",
                "Установите Node.js, чтобы запускать JavaScript:\n"
                "  Arch/CachyOS: sudo pacman -S nodejs npm\n"
                "  Debian/Ubuntu: sudo apt install nodejs\n"
                "  Windows: https://nodejs.org/",
                "node",
            )
        cmd = [node, path, *args]
        if source_wants_input(path, ext):
            result = launch_terminal(cmd, cwd, f"NeoPad — {display}")
            result.update({"command": f"node {display}", "stage": "run"})
            return result
        result = _exec(cmd, cwd, RUN_TIMEOUT)
        result.update({"command": f"node {display}", "stage": "run"})
        return result

    # ---- Rust ------------------------------------------------------------ #
    if ext == ".rs":
        compiler = find_compiler("rustc")
        if not compiler:
            return _missing_runtime(
                "Rust compiler",
                "Установите Rust через rustup: https://rustup.rs/\n"
                "  Arch/CachyOS: sudo pacman -S rust\n"
                "После установки перезапустите NeoPad.",
                "rustc",
            )
        exe, exe_rel = _build_target(path)
        comp = _exec([compiler, "-O", path, "-o", exe], cwd, COMPILE_TIMEOUT)
        comp.update({
            "command": f"rustc {display} -o {exe_rel}",
            "stage": "compile",
        })
        if comp["timedOut"] or comp["code"] != 0:
            comp["compiled"] = False
            return comp
        run_command = f"./{exe_rel}" if not IS_WINDOWS else exe_rel
        if source_wants_input(path, ext):
            result = launch_terminal([exe, *args], cwd, f"NeoPad — {display}")
            result.update({
                "command": run_command, "stage": "run", "compiled": True,
                "compilerOutput": comp["stderr"],
                "compilerDuration": comp["duration"],
            })
            return result
        result = _exec([exe, *args], cwd, RUN_TIMEOUT)
        result.update({
            "command": run_command, "stage": "run", "compiled": True,
            "compilerOutput": comp["stderr"],
            "compilerDuration": comp["duration"],
        })
        return result

    # ---- C# -------------------------------------------------------------- #
    if ext in (".cs", ".csx"):
        compiler = shutil.which("csc") or shutil.which("csc.exe")
        mono = shutil.which("mcs") or shutil.which("mcs.exe")
        dotnet = shutil.which("dotnet") or shutil.which("dotnet.exe")
        if compiler or mono:
            exe, exe_rel = _build_target(path)
            if compiler:
                cmd = [compiler, "-nologo", f"-out:{exe}", path]
            else:
                cmd = [mono, f"-out:{exe}", path]
            comp = _exec(cmd, cwd, COMPILE_TIMEOUT)
            comp.update({"command": f"csc {display} -out:{exe_rel}", "stage": "compile"})
            if comp["timedOut"] or comp["code"] != 0:
                comp["compiled"] = False
                return comp
            run_command = f"./{exe_rel}" if not IS_WINDOWS else exe_rel
            if source_wants_input(path, ext):
                result = launch_terminal([exe, *args], cwd, f"NeoPad — {display}")
                result.update({
                    "command": run_command, "stage": "run", "compiled": True,
                    "compilerOutput": comp["stderr"],
                    "compilerDuration": comp["duration"],
                })
                return result
            result = _exec([exe, *args], cwd, RUN_TIMEOUT)
            result.update({
                "command": run_command, "stage": "run", "compiled": True,
                "compilerOutput": comp["stderr"],
                "compilerDuration": comp["duration"],
            })
            return result

        if dotnet:
            stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", os.path.splitext(os.path.basename(path))[0])
            project_dir = os.path.join(BUILD, f"cs_{stem}")
            os.makedirs(project_dir, exist_ok=True)
            csproj = (
                '<Project Sdk="Microsoft.NET.Sdk">\n'
                "  <PropertyGroup>\n"
                "    <OutputType>Exe</OutputType>\n"
                "    <TargetFramework>net8.0</TargetFramework>\n"
                "    <ImplicitUsings>enable</ImplicitUsings>\n"
                "    <Nullable>enable</Nullable>\n"
                "  </PropertyGroup>\n"
                "</Project>\n"
            )
            try:
                with open(os.path.join(project_dir, "NeoPad.csproj"), "w", encoding="utf-8") as fh:
                    fh.write(csproj)
                shutil.copyfile(path, os.path.join(project_dir, "Program.cs"))
            except OSError as exc:
                raise ValueError(f"Не удалось подготовить C# проект: {exc}")
            cmd = [dotnet, "run", "--project", project_dir, "-c", "Release", "--", *args]
            if source_wants_input(path, ext):
                result = launch_terminal(cmd, project_dir, f"NeoPad — {display}")
                result.update({"command": f"dotnet run {display}", "stage": "run"})
                return result
            result = _exec(cmd, project_dir, COMPILE_TIMEOUT)
            result.update({"command": f"dotnet run {display}", "stage": "run"})
            return result

        return _missing_runtime(
            "C# toolchain",
            "Установите .NET SDK или Mono:\n"
            "  Arch/CachyOS: sudo pacman -S dotnet-sdk\n"
            "  Debian/Ubuntu: sudo apt install dotnet-sdk-8.0\n"
            "  Windows: https://dotnet.microsoft.com/download",
            "dotnet",
        )

    # ---- HTML preview ---------------------------------------------------- #
    if ext in (".html", ".htm"):
        url = pathlib.Path(path).as_uri()
        try:
            webbrowser.open(url)
        except OSError as exc:
            raise ValueError(f"Не удалось открыть браузер: {exc}")
        return {
            "code": 0,
            "stdout": "",
            "stderr": "",
            "duration": 0,
            "timedOut": False,
            "command": f"open {display}",
            "stage": "run",
            "preview": True,
            "url": url,
        }

    # ---- C / C++ --------------------------------------------------------- #
    compiler = find_compiler("g++" if ext != ".c" else "gcc")
    if not compiler:
        if IS_WINDOWS:
            hint = (
                "NeoPad ожидает портативный GCC в tools/w64devkit/bin/.\n"
                "Скачайте w64devkit и распакуйте в папку tools (см. README.md), "
                "либо установите MinGW и добавьте его в PATH."
            )
        else:
            hint = (
                "Установите системный GCC через менеджер пакетов, например:\n"
                "  Arch/CachyOS: sudo pacman -S gcc\n"
                "  Debian/Ubuntu: sudo apt install g++\n"
                "  Fedora:       sudo dnf install gcc-c++\n"
                "После установки перезапустите NeoPad."
            )
        return {
            "code": -1,
            "stdout": "",
            "stderr": f"C/C++ компилятор не найден.\n\n{hint}",
            "duration": 0,
            "timedOut": False,
            "command": "g++",
            "stage": "compile",
            "compilerMissing": True,
        }

    exe, exe_rel = _build_target(path)
    std = "-std=c++17" if ext != ".c" else "-std=c17"
    compile_cmd = [compiler, std, "-O2", "-pipe"]
    if IS_WINDOWS:
        compile_cmd.append("-static")
    compile_cmd += [
        "-finput-charset=UTF-8", "-fexec-charset=UTF-8",
        path, "-o", exe,
    ]
    comp = _exec(compile_cmd, cwd, COMPILE_TIMEOUT)
    comp.update({
        "command": f"g++ {display} -o {exe_rel}",
        "stage": "compile",
    })
    if comp["timedOut"] or comp["code"] != 0:
        comp["compiled"] = False
        return comp

    run_command = f"./{exe_rel}" if not IS_WINDOWS else exe_rel
    if source_wants_input(path, ext):
        result = launch_terminal([exe, *args], cwd, f"NeoPad — {display}")
        result.update({
            "command": run_command,
            "stage": "run",
            "compiled": True,
            "compilerOutput": comp["stderr"],
            "compilerDuration": comp["duration"],
        })
        return result

    result = _exec([exe, *args], cwd, RUN_TIMEOUT)
    result.update({
        "command": run_command,
        "stage": "run",
        "compiled": True,
        "compilerOutput": comp["stderr"],
        "compilerDuration": comp["duration"],
    })
    return result


# --------------------------------------------------------------------------- #
# HTTP server
# --------------------------------------------------------------------------- #

class Handler(SimpleHTTPRequestHandler):
    server_version = "NeoPad/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC, **kwargs)

    # -- infrastructure ---------------------------------------------------- #

    def log_message(self, fmt, *args):  # keep console clean
        if sys.stderr is None:
            return
        try:
            sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
        except (OSError, ValueError):
            pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def guess_type(self, path):
        base = super().guess_type(path)
        if base.startswith("text/") or base in (
            "application/javascript", "application/json", "image/svg+xml"
        ):
            return base + "; charset=utf-8"
        return base

    def _json(self, payload: dict, status: int = 200) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            # The browser tab was closed mid-response — nothing to report.
            pass

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"Некорректный JSON: {exc}")

    # -- routing ----------------------------------------------------------- #

    def do_GET(self):  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        try:
            if parsed.path.startswith("/api/"):
                return self._api_get(parsed.path, urllib.parse.parse_qs(parsed.query))
            if parsed.path == "/":
                self.path = "/index.html"
            return super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 500)

    def do_POST(self):  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        try:
            if not parsed.path.startswith("/api/"):
                return self._json({"error": "Not found"}, 404)
            body = self._body()
            return self._api_post(parsed.path, body)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except ValueError as exc:
            self._json({"error": str(exc)}, 400)
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 500)

    def do_DELETE(self):  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        try:
            body = self._body() if int(self.headers.get("Content-Length") or 0) else {}
            qs = urllib.parse.parse_qs(parsed.query)
            path = body.get("path") or (qs.get("path") or [""])[0]
            if not path:
                raise ValueError("Не указан путь")
            return self._delete(path)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except ValueError as exc:
            self._json({"error": str(exc)}, 400)
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 500)

    # -- API --------------------------------------------------------------- #

    def _api_get(self, path: str, qs: dict):
        global LAST_PING
        if path == "/api/ping":
            LAST_PING = time.time()
            return self._json({"ok": True})
        if path == "/api/tree":
            return self._json(scan_workspace())
        if path == "/api/info":
            proj = project_payload()
            return self._json({
                "root": ROOT,
                "workspace": get_root(),
                "project": proj["active"],
                "projects": proj["projects"],
                "home": HOME,
                "sep": os.sep,
                "python": sys.version.split()[0],
                "pythonExe": sys.executable,
                "gpp": find_compiler("g++"),
                "gcc": find_compiler("gcc"),
                "rustc": find_compiler("rustc"),
                "node": shutil.which("node"),
                "git": git_available(),
                "dotnet": shutil.which("dotnet"),
                "csc": shutil.which("csc") or shutil.which("mcs"),
                "platform": sys.platform,
            })
        if path == "/api/projects":
            return self._json(project_payload())
        if path == "/api/fs/roots":
            return self._json(fs_roots())
        if path == "/api/fs/list":
            return self._json(fs_list((qs.get("path") or [""])[0]))
        if path == "/api/git":
            return self._json(git_info())
        if path == "/api/read":
            rel = (qs.get("path") or [""])[0]
            return self._read(rel)
        if path == "/api/exists":
            rel = (qs.get("path") or [""])[0]
            try:
                target = resolve_target(rel)
                exists = os.path.exists(target)
            except ValueError:
                exists = False
            return self._json({"exists": exists})
        if path == "/api/reveal":
            target = get_root()
            try:
                if IS_WINDOWS:
                    os.startfile(target)  # type: ignore[attr-defined]
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", target])
                else:
                    subprocess.Popen(
                        ["xdg-open", target],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
            except OSError as exc:
                raise ValueError(f"Не удалось открыть папку: {exc}")
            return self._json({"ok": True})
        return self._json({"error": "Not found"}, 404)

    def _api_post(self, path: str, body: dict):
        global LAST_PING, BYE_AT
        if path == "/api/ping":
            LAST_PING = time.time()
            return self._json({"ok": True})
        if path == "/api/bye":
            BYE_AT = time.time()
            return self._json({"ok": True})
        if path == "/api/shutdown":
            self._json({"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if path == "/api/projects/open":
            target = resolve_target(body.get("path") or "")
            return self._json(register_project(target))
        if path == "/api/projects/create":
            return self._project_create(body)
        if path == "/api/projects/remove":
            return self._json(remove_project(body.get("path") or ""))
        if path == "/api/git/init":
            return self._json(git_init())
        if path == "/api/git/branch":
            return self._json(git_create_branch(
                body.get("name") or "",
                bool(body.get("checkout", True)),
            ))
        if path == "/api/git/checkout":
            return self._json(git_checkout(body.get("name") or ""))
        if path == "/api/write":
            return self._write(body)
        if path == "/api/new":
            return self._new_file(body)
        if path == "/api/folder":
            return self._new_folder(body)
        if path == "/api/rename":
            return self._rename(body)
        if path == "/api/delete":
            return self._delete(body.get("path", ""))
        if path == "/api/run":
            return self._run(body)
        return self._json({"error": "Not found"}, 404)

    def _project_create(self, body: dict):
        name = validate_name(body.get("name") or "")
        parent = resolve_target(body.get("parent") or HOME)
        if not os.path.isdir(parent):
            raise ValueError("Папка для проекта не найдена")
        target = os.path.join(parent, name)
        if os.path.exists(target):
            raise ValueError("Папка с таким именем уже существует")
        try:
            os.makedirs(target)
        except OSError as exc:
            raise ValueError(f"Не удалось создать проект: {exc}")
        if body.get("git") and git_available():
            init = _git(["init"], target, 20)
            if init["code"] == 0:
                _git_initial_commit(target)
        payload = register_project(target)
        payload["path"] = target.replace("\\", "/")
        return self._json(payload)

    def _read(self, rel: str):
        target = resolve_target(rel)
        if not os.path.isfile(target):
            raise ValueError("Файл не найден")
        size = os.path.getsize(target)
        if size > MAX_READ:
            raise ValueError("Файл слишком большой для редактора (> 2 МБ)")
        with open(target, "r", encoding="utf-8-sig", errors="replace") as fh:
            content = fh.read()
        return self._json({
            "path": rel_path(target),
            "content": content,
            "size": size,
            "mtime": os.path.getmtime(target),
        })

    def _write(self, body: dict):
        rel = body.get("path") or ""
        content = body.get("content")
        if not isinstance(content, str):
            raise ValueError("Нет содержимого")
        target = resolve_target(rel)
        os.makedirs(os.path.dirname(target) or get_root(), exist_ok=True)
        with open(target, "w", encoding="utf-8", newline="") as fh:
            fh.write(content)
        return self._json({
            "ok": True,
            "path": rel_path(target),
            "size": os.path.getsize(target),
            "mtime": os.path.getmtime(target),
        })

    def _new_file(self, body: dict):
        folder_rel = (body.get("dir") or "").strip().strip("/")
        folder = safe_path(folder_rel) if folder_rel else get_root()
        if not os.path.isdir(folder):
            raise ValueError("Папка не найдена")
        name = validate_name(body.get("name") or "untitled.py")
        target = os.path.join(folder, name)
        if os.path.exists(target):
            raise ValueError("Файл с таким именем уже существует")
        with open(target, "x", encoding="utf-8", newline="") as fh:
            fh.write(body.get("content") or "")
        return self._json({"ok": True, "path": rel_path(target)})

    def _new_folder(self, body: dict):
        folder_rel = (body.get("dir") or "").strip().strip("/")
        parent = safe_path(folder_rel) if folder_rel else get_root()
        name = validate_name(body.get("name") or "new-folder")
        target = os.path.join(parent, name)
        if os.path.exists(target):
            raise ValueError("Папка уже существует")
        os.makedirs(target)
        return self._json({"ok": True, "path": rel_path(target)})

    def _rename(self, body: dict):
        src = resolve_target(body.get("path") or "")
        if not os.path.exists(src):
            raise ValueError("Файл не найден")
        folder = os.path.dirname(src)
        name = validate_name(body.get("name") or "")
        dst = os.path.join(folder, name)
        if os.path.normcase(src) == os.path.normcase(dst):
            return self._json({"ok": True, "path": rel_path(src)})
        if os.path.exists(dst):
            raise ValueError("Такое имя уже занято")
        os.rename(src, dst)
        return self._json({"ok": True, "old": rel_path(src), "path": rel_path(dst)})

    def _delete(self, rel: str):
        target = safe_path(rel)
        if os.path.isdir(target):
            if os.listdir(target):
                raise ValueError("Папка не пуста")
            os.rmdir(target)
        elif os.path.isfile(target):
            os.remove(target)
        else:
            raise ValueError("Файл не найден")
        return self._json({"ok": True})

    def _run(self, body: dict):
        rel = body.get("path") or ""
        args = body.get("args") or []
        return self._json(run_code(rel, args if isinstance(args, list) else []))


# --------------------------------------------------------------------------- #
# launcher
# --------------------------------------------------------------------------- #

def free_port(preferred: int | None = None) -> int:
    if preferred:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", preferred))
                return preferred
            except OSError:
                pass
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def neopad_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/info", timeout=1.2
        ) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return isinstance(data, dict) and "workspace" in data and "gpp" in data
    except Exception:  # noqa: BLE001
        return False


def watchdog(server: ThreadingHTTPServer) -> None:
    """Stop the server a moment after the window is closed."""
    while True:
        time.sleep(1.0)
        if BYE_AT is not None and time.time() - BYE_AT > 2.5:
            server.shutdown()
            return
        if time.time() - LAST_PING > 600:
            server.shutdown()
            return


BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]

# (command, supports Chrome-style --app mode)
LINUX_BROWSERS = [
    ("google-chrome-stable", True),
    ("google-chrome", True),
    ("chromium", True),
    ("chromium-browser", True),
    ("microsoft-edge", True),
    ("brave-browser", True),
    ("firefox", False),
]


def create_server(host: str, port: int) -> tuple[ThreadingHTTPServer | None, str]:
    """Start the HTTP server (or reuse an already running one).

    Returns (server, url). `server` is None when NeoPad is already running;
    the caller should then attach a window to the existing URL.
    """
    ensure_dirs()
    if port and neopad_running(port):
        return None, f"http://{host}:{port}/"
    actual = free_port(port or 0)
    server = ThreadingHTTPServer((host, actual), Handler)
    return server, f"http://{host}:{actual}/"


def print_banner(url: str) -> None:
    print("=" * 64)
    print("  NeoPad — Python, C/C++, Rust, C#, JS, HTML, CSS")
    print(f"  UI:        {url}")
    print(f"  Project:   {get_root()}")
    print(f"  g++:       {find_compiler('g++') or 'не найден'}")
    print(f"  rustc:     {find_compiler('rustc') or 'не найден'}")
    print(f"  node:      {shutil.which('node') or 'не найден'}")
    print(f"  git:       {git_available() or 'не найден'}")
    print("  Ctrl+C — остановить сервер")
    print("=" * 64)


def open_window(url: str) -> None:
    if IS_WINDOWS:
        for exe in BROWSERS:
            if os.path.isfile(exe):
                try:
                    subprocess.Popen(
                        [
                            exe,
                            f"--app={url}",
                            "--window-size=1500,940",
                            "--window-position=90,40",
                            "--disable-features=CalculateNativeWinOcclusion",
                        ],
                        creationflags=CREATE_NO_WINDOW,
                    )
                    return
                except OSError:
                    continue
    else:
        for name, app_mode in LINUX_BROWSERS:
            exe = shutil.which(name)
            if not exe:
                continue
            if app_mode:
                cmd = [
                    exe,
                    f"--app={url}",
                    "--window-size=1500,940",
                    "--window-position=90,40",
                    "--disable-features=CalculateNativeWinOcclusion",
                ]
            else:
                # Firefox has no --app; open a normal window with no chrome UI
                # flags available, so just use a dedicated window.
                cmd = [exe, "--new-window", url]
            try:
                subprocess.Popen(
                    cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return
            except OSError:
                continue
    webbrowser.open(url)


def main() -> None:
    ensure_std_streams()
    parser = argparse.ArgumentParser(description="NeoPad — Neovim-inspired editor")
    parser.add_argument("--port", type=int, default=7777)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    server, url = create_server(args.host, args.port)
    if server is None:
        print(f"NeoPad уже запущен: {url}")
        if not args.no_browser:
            open_window(url)
        return

    print_banner(url)
    threading.Thread(target=watchdog, args=(server,), daemon=True).start()

    if not args.no_browser:
        threading.Timer(0.45, open_window, args=(url,)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
