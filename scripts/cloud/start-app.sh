#!/usr/bin/env bash
# Runs the real app in a Linux cloud session, with a throwaway profile, for API
# and browser checks. Same server the release API regression expects:
#
#   bash scripts/cloud/start-app.sh          starts it on 127.0.0.1:3799 and waits
#   bash scripts/cloud/start-app.sh stop     stops it
#   npm run verifica:schimbarea -- --suita regression:api                   runs against it
#
# Open http://127.0.0.1:3799/api/codevalanche/auth/dev-signin?next=/studio to
# sign in as the local dev user. The session secret is the regression's public
# dev-only value. Production ignores every opt-in below.
set -u -o pipefail

PORT="${PORT:-3799}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN="${CV_RUN_ROOT:-/tmp/cv-app}"
PID_FILE="$RUN/server.pid"
LOG_FILE="$RUN/server.log"
cd "$ROOT"
. scripts/cloud/env.sh

if [ "${1:-}" = "stop" ]; then
  if [ -f "$PID_FILE" ]; then
    kill -- "-$(cat "$PID_FILE")" 2>/dev/null || kill "$(cat "$PID_FILE")" 2>/dev/null
    rm -f "$PID_FILE"
    echo "stopped"
  else
    echo "not running"
  fi
  exit 0
fi

mkdir -p "$RUN/home" "$RUN/user-data" "$RUN/workspaces" "$RUN/events"

RELEASE="$ROOT/desktop/native/rust/target/release"
host_env=()
add_host() {
  [ -x "$RELEASE/$2" ] && host_env+=("$1=$RELEASE/$2")
}
add_host CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH codevalanche-native-host
add_host CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE codevalanche-engine-host
add_host CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE codevalanche-engine-control
add_host CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE codevalanche-pty-host

setsid env "${host_env[@]}" \
  HOME="$RUN/home" \
  NODE_ENV=development \
  CODEVALANCHE_SESSION_SECRET=codevalanche-api-regression-secret-dev-only \
  CODEVALANCHE_WORKSPACE_ROOT="$RUN/workspaces" \
  CREATOR_WORKSPACE_ROOT="$RUN/workspaces" \
  CODEVALANCHE_DESKTOP_USER_DATA_DIR="$RUN/user-data" \
  CODEVALANCHE_AGENT_EVENT_LOG_ROOT="$RUN/events" \
  CODEVALANCHE_MANAGED_ENGINE_PORT=11933 \
  CODEVALANCHE_DEV_REQUIRE_ISOLATION=1 \
  CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN=1 \
  CODEVALANCHE_ALLOW_LOCAL_DEV=1 \
  CODEVALANCHE_DEV_SIGNIN=1 \
  CODEVALANCHE_PREVIEW_INSPECTOR=1 \
  CODEVALANCHE_MULTI_AGENT_EXECUTION_ENABLED=1 \
  npm run dev -- -p "$PORT" -H 127.0.0.1 > "$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"

for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$PORT/api/codevalanche/auth/dev-signin?next=/studio"; then
    echo "ready on http://127.0.0.1:$PORT (log: $LOG_FILE)"
    exit 0
  fi
  sleep 3
done
echo "not ready after 6 minutes; last log lines:"
tail -n 30 "$LOG_FILE"
exit 1
