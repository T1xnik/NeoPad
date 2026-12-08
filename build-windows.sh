#!/usr/bin/env bash
# Build a portable NeoPad for Windows x64 (no Python installation required).
#
# Requirements on the build machine:
#   - clang + lld-link/llvm-rc targeting x86_64-w64-windows-gnu
#   - the bundled tools/w64devkit (headers/libs used as a MinGW sysroot)
#   - curl, unzip, zip
#
# Usage:
#   ./build-windows.sh          # lite package (Python only)
#   ./build-windows.sh --full   # + portable GCC for C++
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PYVER="${PYVER:-3.14.9}"
FULL=0
[[ "${1:-}" == "--full" ]] && FULL=1

DIST="$HERE/dist"
CACHE="$DIST/.cache"
NAME="NeoPad-Windows"
[[ $FULL -eq 1 ]] && NAME="NeoPad-Windows-Full"
STAGE="$DIST/$NAME"
ZIPNAME="$NAME.zip"
W64="$HERE/tools/w64devkit"
PYZIP="python-$PYVER-embed-amd64.zip"
PYURL="https://www.python.org/ftp/python/$PYVER/$PYZIP"

for tool in clang llvm-rc curl unzip python3 file; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "build-windows: не найден $tool" >&2
        exit 1
    }
done
[[ -d "$W64/include" && -d "$W64/lib" ]] || {
    echo "build-windows: нужен tools/w64devkit с заголовками и библиотеками" >&2
    exit 1
}

mkdir -p "$DIST" "$CACHE"
if [[ ! -f "$CACHE/$PYZIP" ]]; then
    echo "Скачиваю $PYZIP..."
    curl -fL --retry 3 --retry-delay 2 -o "$CACHE/$PYZIP.part" "$PYURL"
    mv "$CACHE/$PYZIP.part" "$CACHE/$PYZIP"
fi

echo "Собираю $NAME..."
rm -rf "$STAGE"
mkdir -p "$STAGE/workspace"

unzip -q "$CACHE/$PYZIP" -d "$STAGE/python"
PTH="$(find "$STAGE/python" -maxdepth 1 -name 'python*._pth' | head -1)"
if [[ -n "$PTH" ]] && ! grep -qx '\.\.' "$PTH"; then
    printf '..\n' >> "$PTH"
fi

cp "$HERE/app.py" "$STAGE/"
cp -a "$HERE/static" "$STAGE/static"
cp "$HERE/windows/README-Windows.txt" "$STAGE/README-Windows.txt"
cp "$HERE/windows/NeoPad.vbs" "$STAGE/NeoPad.vbs"

for demo in hello.py main.cpp; do
    [[ -f "$HERE/workspace/$demo" ]] && cp "$HERE/workspace/$demo" "$STAGE/workspace/$demo"
done

cat > "$STAGE/NeoPad.bat" <<'BAT'
@echo off
cd /d "%~dp0"
start "" "%~dp0python\pythonw.exe" "%~dp0app.py"
BAT

# Small MinGW CRT quirk: lld asks for libgcc_eh.a, while GCC 16 ships only
# libgcc.a for this target. The launcher uses no C++ exceptions/unwinding.
LIBGCC="$(find "$W64/lib/gcc/x86_64-w64-mingw32" -name libgcc.a | sort | head -1)"
[[ -n "$LIBGCC" ]] || {
    echo "build-windows: не найден libgcc.a в w64devkit" >&2
    exit 1
}
mkdir -p "$CACHE/lib"
ln -sfn "$LIBGCC" "$CACHE/lib/libgcc_eh.a"

RES="$CACHE/neopad.res"
(
    cd "$HERE/windows"
    llvm-rc /fo "$RES" neopad.rc
)

clang \
    --target=x86_64-w64-windows-gnu \
    --sysroot="$W64" \
    -fuse-ld=lld \
    -municode -mwindows -O2 -s \
    "$HERE/windows/launcher.c" "$RES" \
    -L"$CACHE/lib" \
    -o "$STAGE/NeoPad.exe"

file "$STAGE/NeoPad.exe" | grep -q 'PE32+ executable' || {
    echo "build-windows: NeoPad.exe не похож на Windows PE" >&2
    exit 1
}

if [[ $FULL -eq 1 ]]; then
    echo "Добавляю портативный GCC..."
    cp -a "$HERE/tools" "$STAGE/tools"
    rm -f "$STAGE/tools/w64devkit.7z.exe"
fi

rm -rf "$STAGE/__pycache__"
rm -f "$DIST/$ZIPNAME"
python3 - "$DIST" "$NAME" "$ZIPNAME" <<'PY'
import os
import sys
import zipfile

dist, name, zipname = sys.argv[1], sys.argv[2], sys.argv[3]
stage = os.path.join(dist, name)
target = os.path.join(dist, zipname)

with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(stage):
        dirs.sort()
        for filename in sorted(files):
            full = os.path.join(root, filename)
            arc = os.path.relpath(full, dist)
            zf.write(full, arc)
print(f"{target}: {os.path.getsize(target) / (1024 * 1024):.1f} MiB")
PY

echo
echo "Готово: $DIST/$ZIPNAME"
du -h "$DIST/$ZIPNAME"
sha256sum "$DIST/$ZIPNAME"
