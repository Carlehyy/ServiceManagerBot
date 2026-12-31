@echo off
setlocal
pushd "%~dp0.." || exit /b 1
node scripts\assistant-pilot.mjs verify
set "result=%errorlevel%"
popd
pause
exit /b %result%
