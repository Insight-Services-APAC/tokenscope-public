#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

PORT="${SMOKE_PORT:-3450}"
HOST="${SMOKE_HOST:-127.0.0.1}"
URL="http://${HOST}:${PORT}"
LOG="$(mktemp)"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Stopping dev server (pid $SERVER_PID)..."
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$LOG"
}
trap cleanup EXIT

echo "Starting Nuxt dev server on ${URL}..."
NUXT_TELEMETRY_DISABLED=1 \
NUXT_OIDC_AUTH_DEV_MODE=true \
NUXT_PUBLIC_AUTH_DEV_MODE=true \
NUXT_SESSION_SECRET=smoke-secret-padding-to-32-or-more-chars \
npx nuxt dev --host "$HOST" --port "$PORT" > "$LOG" 2>&1 &
SERVER_PID=$!

echo "Waiting for ${URL}..."
for i in $(seq 1 90); do
  if curl -sf -o /dev/null -m 2 "${URL}/"; then
    echo "Dev server up after ${i}s"
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Dev server crashed. Log tail:"
    tail -80 "$LOG"
    exit 1
  fi
  sleep 1
done

if ! curl -sf -o /dev/null -m 5 "${URL}/"; then
  echo "Dev server did not respond within 90s. Log tail:"
  tail -80 "$LOG"
  exit 1
fi

echo "Running playwright-cli smoke checks..."
BASE_URL="$URL" node tests/smoke/chrome.smoke.mjs
echo "Smoke OK"
