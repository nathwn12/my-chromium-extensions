@echo off
setlocal
set "SETUP_EXIT=0"
set "SETUP_PAUSE="
if "%~1"=="" if not defined SETUP_NO_PAUSE set "SETUP_PAUSE=1"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1" %*
set "SETUP_EXIT=%ERRORLEVEL%"
if defined SETUP_PAUSE (
  echo.
  pause
)
exit /b %SETUP_EXIT%