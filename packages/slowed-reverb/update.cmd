@echo off
setlocal
call "%~dp0..\..\update.cmd" %*
exit /b %ERRORLEVEL%
