@echo off
rem ---------------------------------------------------------------------------
rem Heimdall gateway launcher (Windows).
rem
rem Deliberately a plain launcher, not a supervisor: no restart loops, no PID
rem files. For an always-on service, wrap this with NSSM or use a Scheduled Task
rem (the Linux equivalent is a systemd unit) so restarts, log rotation, and
rem boot-time start are handled by the platform.
rem ---------------------------------------------------------------------------
setlocal

rem Run from the project root so ./data, ./ui, and .env resolve no matter where
rem this script was invoked from.
pushd "%~dp0"

where deno >nul 2>nul
if errorlevel 1 (
	echo [start] ERROR: 'deno' was not found on PATH.
	echo [start]
	echo [start] Install Deno 2.x, then reopen the terminal:
	echo [start]   irm https://deno.land/install.ps1 ^| iex
	echo [start] or with winget:
	echo [start]   winget install DenoLand.Deno
	echo [start] Docs: https://docs.deno.com/runtime/getting_started/installation/
	popd
	exit /b 1
)

rem Deno loads .env itself via --env-file; we only decide whether to pass it.
set "ENV_FILE_ARG="
if exist ".env" (
	set "ENV_FILE_ARG=--env-file=.env"
	echo [start] config: .env
) else (
	echo [start] config: defaults ^(no .env found - copy .env.example to .env to customize^)
)

rem The launcher cannot resolve DATA_DIR/LOG_PATH set inside .env (Deno reads
rem that file, not cmd), so point at the banner instead of guessing a path.
echo [start] logs: console below, plus heimdall.log in the data dir
echo [start]        exact paths are printed in the startup summary
echo [start] press Ctrl+C to stop; in-flight requests are drained first
echo.

rem --unstable-kv is required: the control-plane store is Deno KV.
deno run %ENV_FILE_ARG% --unstable-kv -A main.ts
set "EXIT_CODE=%ERRORLEVEL%"

popd
exit /b %EXIT_CODE%
