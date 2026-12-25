#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

PORT="${E2E_PORT:-3450}"
URL="http://127.0.0.1:${PORT}"
LOG="$(mktemp)"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$LOG"
}
trap cleanup EXIT

# why(invariant): E2E_SKIP_STACK=1 is for a caller whose Postgres and fake monitor are already running.
if [ "${E2E_SKIP_STACK:-}" != 1 ]; then
  echo "[e2e] starting dev stack..."
  bash scripts/dev-stack.sh up >/dev/null 2>&1
  sleep 6
fi

export DATABASE_URL="${DATABASE_URL:-postgresql://tokenscope:tokenscope@${CW_WORKER_NAME:-tokenscope}-postgres:5432/tokenscope}"
export NUXT_AZURE_MONITOR_ENDPOINT="${NUXT_AZURE_MONITOR_ENDPOINT:-http://${CW_WORKER_NAME:-tokenscope}-fake-azure-monitor:8080}"
export NUXT_OIDC_AUTH_DEV_MODE=true
export NUXT_PUBLIC_AUTH_DEV_MODE=true
export NUXT_ALLOW_PERSONA_OVERRIDE=true
export NUXT_SESSION_SECRET=${NUXT_SESSION_SECRET:-e2e-secret-padded-to-thirty-two-chars-or-more}
export NUXT_HMAC_SESSION_KEY=${NUXT_HMAC_SESSION_KEY:-e2e-hmac-padded-to-thirty-two-chars-or-more}
export NUXT_TELEMETRY_DISABLED=1
export TOKENSCOPE_REPORT_CACHE_TTL_MS=0
export SEED_RESET=true
export BASE_URL="$URL"

echo "[e2e] migrate + seed..."
npx tsx drizzle/migrate.ts >/dev/null
npx tsx drizzle/seed.ts >/dev/null

if curl -sf -o /dev/null -m 2 "${URL}/api/v1/auth/me" 2>/dev/null; then
  echo "[e2e] ERROR: something already answers on ${URL} — refusing to run against a server this script did not start."
  echo "[e2e] Find it:  ps -eo pid,etimes,cmd | grep 'nuxt dev'   then kill that PID."
  echo "[e2e] Do NOT use pkill -f: it matches this shell's own command line and SIGTERMs your session."
  exit 1
fi

echo "[e2e] booting Nuxt on ${URL}..."
./node_modules/.bin/nuxt dev --host 127.0.0.1 --port "$PORT" > "$LOG" 2>&1 &
SERVER_PID=$!

for i in $(seq 1 90); do
  if curl -sf -o /dev/null -m 2 "${URL}/api/v1/auth/me"; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Nuxt crashed. Tail:"; tail -80 "$LOG"; exit 1
  fi
  sleep 1
done

echo "[e2e] running playwright..."
node node_modules/@playwright/test/cli.js test "$@" --project chromium

if [ $# -eq 0 ]; then
  echo "[e2e] admin navigation gate..."
  BASE_URL="$URL" node tests/smoke/admin-nav-timing.mjs
fi
