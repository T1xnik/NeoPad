/*
 * NeoPad.exe — tiny native Windows launcher.
 *
 * Starts the bundled python\pythonw.exe app.py from the folder containing
 * NeoPad.exe, with no console window. stdout/stderr are redirected to
 * %LOCALAPPDATA%\NeoPad\neopad.log for diagnostics.
 *
 * Build with:
 *   clang --target=x86_64-w64-windows-gnu --sysroot=... -municode -mwindows
 */

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <wchar.h>

#define APP_NAME L"NeoPad"
#define PATH_CAP 32768

static void show_error(const wchar_t *detail) {
    wchar_t msg[2048];
    swprintf(msg, 2048, L"Не удалось запустить NeoPad.\n\n%s", detail);
    msg[2047] = L'\0';
    MessageBoxW(NULL, msg, APP_NAME, MB_ICONERROR | MB_OK);
}

static void dirname_of(wchar_t *path) {
    wchar_t *slash = wcsrchr(path, L'\\');
    if (slash) {
        *slash = L'\0';
    }
}

static BOOL file_exists(const wchar_t *path) {
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static HANDLE open_log(wchar_t *log_path, size_t cap) {
    wchar_t base[PATH_CAP];
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", base, PATH_CAP);
    if (n == 0 || n >= PATH_CAP) {
        n = GetTempPathW(PATH_CAP, base);
        if (n == 0 || n >= PATH_CAP) {
            wcscpy(base, L".");
        }
    }

    wchar_t log_dir[PATH_CAP];
    swprintf(log_dir, PATH_CAP, L"%s\\NeoPad", base);
    log_dir[PATH_CAP - 1] = L'\0';
    CreateDirectoryW(log_dir, NULL);

    swprintf(log_path, cap, L"%s\\neopad.log", log_dir);
    if (cap > 0) {
        log_path[cap - 1] = L'\0';
    }

    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;

    return CreateFileW(
        log_path,
        FILE_APPEND_DATA,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        &sa,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
}

static HANDLE open_nul(DWORD access) {
    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;

    return CreateFileW(
        L"NUL",
        access,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        &sa,
        OPEN_EXISTING,
        0,
        NULL
    );
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR cmd_line, int show) {
    (void)instance;
    (void)previous;
    (void)show;

    wchar_t exe[PATH_CAP];
    DWORD len = GetModuleFileNameW(NULL, exe, PATH_CAP);
    if (len == 0 || len >= PATH_CAP) {
        show_error(L"Не удалось определить путь к NeoPad.exe.");
        return 1;
    }

    wchar_t app_dir[PATH_CAP];
    wcscpy(app_dir, exe);
    dirname_of(app_dir);

    wchar_t python[PATH_CAP];
    wchar_t script[PATH_CAP];
    swprintf(python, PATH_CAP, L"%s\\python\\pythonw.exe", app_dir);
    swprintf(script, PATH_CAP, L"%s\\app.py", app_dir);
    python[PATH_CAP - 1] = L'\0';
    script[PATH_CAP - 1] = L'\0';

    if (!file_exists(python)) {
        show_error(L"Не найден python\\pythonw.exe.\nРаспакуйте архив NeoPad полностью, сохранив папку python.");
        return 1;
    }
    if (!file_exists(script)) {
        show_error(L"Не найден app.py рядом с NeoPad.exe.\nРаспакуйте архив NeoPad полностью.");
        return 1;
    }

    wchar_t command[PATH_CAP];
    const wchar_t *extra = (cmd_line && *cmd_line) ? cmd_line : L"";
    swprintf(
        command,
        PATH_CAP,
        L"\"%s\" \"%s\"%s%s",
        python,
        script,
        (*extra) ? L" " : L"",
        extra
    );
    command[PATH_CAP - 1] = L'\0';

    wchar_t log_path[PATH_CAP];
    HANDLE log = open_log(log_path, PATH_CAP);

    HANDLE nul_in = open_nul(GENERIC_READ);
    HANDLE nul_out = open_nul(GENERIC_WRITE);

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul_in;
    si.hStdOutput = (log != INVALID_HANDLE_VALUE) ? log : nul_out;
    si.hStdError = (log != INVALID_HANDLE_VALUE) ? log : nul_out;

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));

    BOOL ok = CreateProcessW(
        python,
        command,
        NULL,
        NULL,
        TRUE,
        CREATE_NO_WINDOW,
        NULL,
        app_dir,
        &si,
        &pi
    );

    if (ok) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    } else {
        wchar_t detail[512];
        swprintf(detail, 512, L"CreateProcessW завершился с ошибкой %lu.", GetLastError());
        detail[511] = L'\0';
        show_error(detail);
    }

    if (log != INVALID_HANDLE_VALUE) {
        CloseHandle(log);
    }
    if (nul_in != INVALID_HANDLE_VALUE) {
        CloseHandle(nul_in);
    }
    if (nul_out != INVALID_HANDLE_VALUE) {
        CloseHandle(nul_out);
    }

    return ok ? 0 : 1;
}
