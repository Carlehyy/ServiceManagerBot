@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "NODE_OPTIONS="
set "NODE_PATH="
set "MXC_FFI_DIR="
"runtime\node.exe" probe.mjs
set "PROBE_RESULT=%ERRORLEVEL%"
if not "%PROBE_RESULT%"=="0" echo BLOCKED - check the report or the error above.
if not "%1"=="--no-pause" pause
exit /b %PROBE_RESULT%
