#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Heimdall gateway launcher (Linux / macOS).
#
# Deliberately a plain launcher, not a supervisor: no restart loops, no PID
# files, no daemonizing. For an always-on service write a systemd unit (or a
# launchd plist on macOS) that runs this script; restarts, boot-time start, and
# log rotation are the platform's job.
#
# If you do write a systemd unit, keep TimeoutStopSec greater than
# SHUTDOWN_TIMEOUT_MS (default 30s) or systemd will SIGKILL mid-drain.
# ---------------------------------------------------------------------------
set -euo pipefail

# Run from the project root so ./data, ./ui, and .env resolve no matter where
# this script was invoked from.
cd "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")"

if ! command -v deno >/dev/null 2>&1; then
	cat >&2 <<'EOF'
[start] ERROR: 'deno' was not found on PATH.

[start] Install Deno 2.x, then reopen the shell:
[start]   curl -fsSL https://deno.land/install.sh | sh
[start] Docs: https://docs.deno.com/runtime/getting_started/installation/
EOF
	exit 1
fi

# Deno loads .env itself via --env-file; we only decide whether to pass it.
deno_args=(--unstable-kv -A)
if [[ -f .env ]]; then
	deno_args=(--env-file=.env "${deno_args[@]}")
	echo "[start] config: .env"
else
	echo "[start] config: defaults (no .env found - copy .env.example to .env to customize)"
fi

# The launcher cannot resolve DATA_DIR/LOG_PATH set inside .env (Deno reads that
# file, not bash), so point at the banner instead of guessing a path.
echo "[start] logs: console below, plus heimdall.log in the data dir"
echo "[start]        exact paths are printed in the startup summary"
echo "[start] press Ctrl+C to stop; in-flight requests are drained first"
echo

# exec replaces this shell so SIGINT/SIGTERM reach Deno directly — otherwise
# bash would absorb them and the graceful-shutdown handler would never run.
# --unstable-kv is required: the control-plane store is Deno KV.
exec deno run "${deno_args[@]}" main.ts
