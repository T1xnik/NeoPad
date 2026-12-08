@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
    echo Python не найден в PATH. Установите Python 3 и повторите.
    pause
    exit /b 1
)

echo Starting NeoPad...
python app.py %*
if errorlevel 1 pause
