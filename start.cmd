@echo off
setlocal
title Answerly - screen answer engine
cd /d "%~dp0"

set "PORT=8123"
set "URL=http://127.0.0.1:%PORT%/"
set "TRIES=0"

echo.
echo   Answerly - starting local server on %URL%
echo.

rem ── already running? just open the browser ──────────────────────────────
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 goto open

rem ── find a way to serve files ──────────────────────────────────────────
set "PY="
where python >nul 2>nul
if not errorlevel 1 set "PY=python"
if not defined PY (
  where py >nul 2>nul
  if not errorlevel 1 set "PY=py"
)

if defined PY goto servepython
where node >nul 2>nul
if not errorlevel 1 goto servenode

echo   Python and Node were both not found.
echo   Install Python from https://www.python.org/downloads/ then run this again.
echo.
pause
exit /b 1

:servepython
start "Answerly server" /min "%PY%" -m http.server %PORT% --bind 127.0.0.1
goto wait

:servenode
start "Answerly server" /min cmd /c "npx --yes serve -l %PORT% ."
goto wait

rem ── wait until the port actually answers (up to ~20s) ─────────────────
:wait
timeout /t 1 >nul
set /a TRIES+=1
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 goto open
if %TRIES% geq 20 goto fail
goto wait

:fail
echo.
echo   The server did not start on port %PORT%.
echo   Run this by hand to see the error:
echo.
echo       python -m http.server %PORT% --bind 127.0.0.1
echo.
pause
exit /b 1

:open
start "" "%URL%"
echo   Answerly is running at %URL%
echo.
echo   Open that URL in Chrome or Edge if the browser did not open it.
echo   Keep this window open while you use it. Close it to stop the server.
echo.
pause
