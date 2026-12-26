@echo off
setlocal
cd /d "%~dp0"

rem Universal self-updater for this developer-mode checkout.
rem Anchored to %~dp0; works from any current directory.
rem Never pushes, never drops stashes or branches, never launches a browser.
set "TASK_NAME=MyChromiumExtensionsSelfUpdate"
set "TASK_CMD=""%~dp0update.cmd"""

if /i "%~1"=="--help" goto :help
if /i "%~1"=="-h" goto :help
if /i "%~1"=="--check" goto :check
if /i "%~1"=="--install-task" goto :install_task
if /i "%~1"=="--uninstall-task" goto :uninstall_task
if not "%~1"=="" goto :usage_error
goto :update

:help
call :print_help
exit /b 0

:usage_error
echo [self-update] ERROR: unknown argument "%~1".
echo.
call :print_help
exit /b 2

:need_git
where git >nul 2>nul || (echo [self-update] ERROR: git is not on PATH. & exit /b 1)
exit /b 0

:need_bun
where bun >nul 2>nul || (echo [self-update] ERROR: bun is not on PATH. & exit /b 1)
exit /b 0

:check
call :need_git || exit /b 1
git rev-parse --is-inside-work-tree >nul 2>nul
if errorlevel 1 (
  echo [self-update] ERROR: %CD% is not a git checkout.
  exit /b 1
)
echo [self-update] --check: fetching origin (read-only)...
git fetch --prune origin
if errorlevel 1 (
  echo [self-update] ERROR: git fetch --prune origin failed; check network and origin.
  exit /b 1
)
set "LOCAL_HEAD="
for /f "delims=" %%H in ('git rev-parse HEAD') do set "LOCAL_HEAD=%%H"
set "REMOTE_HEAD="
for /f "delims=" %%H in ('git rev-parse origin/main') do set "REMOTE_HEAD=%%H"
if not defined LOCAL_HEAD (
  echo [self-update] ERROR: could not resolve HEAD.
  exit /b 1
)
if not defined REMOTE_HEAD (
  echo [self-update] ERROR: could not resolve origin/main.
  exit /b 1
)
if "%LOCAL_HEAD%"=="%REMOTE_HEAD%" (
  echo [self-update] --check: up to date with origin/main [%LOCAL_HEAD%].
) else (
  echo [self-update] --check: origin/main differs from HEAD.
  echo   HEAD:        %LOCAL_HEAD%
  echo   origin/main: %REMOTE_HEAD%
)
echo [self-update] --check: no reset, stash, or branch changes were made.
exit /b 0

:install_task
schtasks /Create /TN "%TASK_NAME%" /TR "%TASK_CMD%" /SC DAILY /ST 03:00 /F
if errorlevel 1 (
  echo [self-update] ERROR: could not install scheduled task "%TASK_NAME%".
  exit /b 4
)
echo [self-update] Installed daily task "%TASK_NAME%" at 03:00.
exit /b 0

:uninstall_task
schtasks /Delete /TN "%TASK_NAME%" /F
if errorlevel 1 (
  echo [self-update] ERROR: could not delete scheduled task "%TASK_NAME%".
  exit /b 4
)
echo [self-update] Removed scheduled task "%TASK_NAME%".
exit /b 0

:update
echo [self-update] Checkout: %CD%
call :need_git || exit /b 1
call :need_bun || exit /b 1
git rev-parse --is-inside-work-tree >nul 2>nul
if errorlevel 1 (
  echo [self-update] ERROR: %CD% is not a git checkout.
  exit /b 1
)
echo [self-update] Fetching origin...
git fetch --prune origin
if errorlevel 1 (
  echo [self-update] ERROR: git fetch --prune origin failed; nothing was overwritten.
  exit /b 1
)

rem Preserve local state before overwriting anything.
set "DIRTY="
for /f "delims=" %%A in ('git status --porcelain --untracked-files^=all') do set "DIRTY=1"
if not defined DIRTY goto :after_stash
set "STAMP=%DATE:/=-%_%TIME::=-%"
set "STAMP=%STAMP: =%"
echo [self-update] Local changes detected; stashing them before reset...
git stash push --include-untracked -m "auto-updater %STAMP%"
if errorlevel 1 (
  echo [self-update] ERROR: git stash push failed; nothing was overwritten.
  exit /b 1
)
:after_stash
set "PREV_HEAD="
for /f "delims=" %%H in ('git rev-parse HEAD') do set "PREV_HEAD=%%H"
if not defined PREV_HEAD (
  echo [self-update] ERROR: could not resolve HEAD.
  exit /b 1
)
git branch -f _pre-update-backup HEAD
if errorlevel 1 (
  echo [self-update] ERROR: could not write _pre-update-backup; nothing was overwritten.
  exit /b 1
)
echo [self-update] Backup ref _pre-update-backup -^> %PREV_HEAD%

echo [self-update] Forcing checkout to origin/main...
git reset --hard origin/main
if errorlevel 1 (
  echo [self-update] ERROR: git reset --hard origin/main failed.
  echo [self-update] Local state is still at %PREV_HEAD% [_pre-update-backup].
  exit /b 1
)
echo [self-update] Stashed edits remain recoverable via git stash list and the local ref _pre-update-backup (git reset --hard _pre-update-backup).

echo [self-update] Gate: bun run check
call bun run check
if errorlevel 1 goto :gate_failed
echo [self-update] Gate passed.
call :print_versions
if errorlevel 1 echo [self-update] WARNING: could not read one or more manifest versions.
echo Next: chrome://extensions -^> Reload
if not defined MY_CHROMIUM_EXTENSIONS_CDP exit /b 0
echo [self-update] Optional CDP reload via %MY_CHROMIUM_EXTENSIONS_CDP%...
node -e "const u=process.env.MY_CHROMIUM_EXTENSIONS_CDP.replace(/\/+$/,'');const k=setTimeout(()=>{console.log('CDP: timeout');process.exit(1)},3000);(async()=>{const r=await fetch(u+'/json/list',{signal:AbortSignal.timeout(2000)});const t=(await r.json()).find(x=>x.type==='page'&&/:\/\/extensions\//.test(x.url||''));if(!t){console.log('CDP: no chrome://extensions tab found');process.exitCode=2;return;}const w=new WebSocket(t.webSocketDebuggerUrl);await new Promise((a,b)=>{w.onopen=a;w.onerror=b;});w.send(JSON.stringify({id:1,method:'Page.reload',params:{ignoreCache:true}}));await new Promise((a,b)=>{w.onmessage=a;w.onerror=b;});w.close();clearTimeout(k);console.log('CDP: reloaded '+t.url);})().catch(e=>{console.log('CDP: '+e.message);process.exit(1)});"
if errorlevel 1 echo [self-update] CDP reload unavailable; reload manually via chrome://extensions.
exit /b 0

:gate_failed
echo [self-update] ERROR: bun run check failed. Rolling back to _pre-update-backup...
git reset --hard _pre-update-backup
if errorlevel 1 (
  echo [self-update] ERROR: automatic rollback failed.
  echo [self-update] Recover manually with: git reset --hard _pre-update-backup
  echo [self-update] Any stash from this run was NOT dropped; check git stash list.
  exit /b 3
)
echo [self-update] Rolled back to %PREV_HEAD%.
echo [self-update] Any stash from this run was NOT dropped; check git stash list.
exit /b 3

:print_versions
echo [self-update] Installed manifest versions:
call :version audio-normalizer || exit /b 1
call :version slowed-reverb || exit /b 1
call :version presence-suite || exit /b 1
exit /b 0

:version
set "V="
for /f "delims=" %%V in ('node -p "require('./packages/%~1/manifest.json').version"') do set "V=%%V"
if not defined V exit /b 1
echo   %~1: %V%
exit /b 0

:print_help
echo Universal self-updater for this checkout (anchored to %~dp0).
echo.
echo Usage: update.cmd [mode]
echo.
echo   (none)            Force-sync to origin/main: fetch, save local state,
echo                     stash dirty files, back up HEAD to _pre-update-backup,
echo                     reset --hard, run bun run check, roll back on failure.
echo   --check           Read-only fetch; report whether origin/main differs.
echo   --install-task    Register a daily 03:00 scheduled task (%TASK_NAME%).
echo   --uninstall-task  Remove the daily scheduled task (%TASK_NAME%).
echo   --help            Show this help. No sync.
echo.
echo Optional reload: set MY_CHROMIUM_EXTENSIONS_CDP to a CDP endpoint
echo (for example http://127.0.0.1:9222) to reload the chrome://extensions tab
echo after a green gate. No browser is ever launched automatically.
echo.
echo Recovery: git stash list, then git stash pop; or git reset --hard _pre-update-backup.
echo Exit codes: 0 success, 1 git/tool failure, 2 bad argument, 3 gate failure (rolled back),
echo             4 scheduled-task failure.
exit /b 0
