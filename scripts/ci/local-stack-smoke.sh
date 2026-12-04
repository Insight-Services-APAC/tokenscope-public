#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

PORT="${PORT:-3450}"
LOG="$(mktemp -d)/dev.log"
DEV_PID=""
CREATED_ENV=0
STARTED_STACK=0

cleanup() {
  local rc=$?
  set +e
  [ -n "$DEV_PID" ] && kill -TERM -- "-$DEV_PID" 2>/dev/null || true
  [ "$STARTED_STACK" = 1 ] && npm run -s dev:stack:down >/dev/null 2>&1
  [ "$CREATED_ENV" = 1 ] && rm -f .env .env.bak
  exit "$rc"
}
trap cleanup EXIT

step() { echo "==> $*"; }

if [ ! -f .env ]; then
  cp .env.example .env
  for k in NUXT_SESSION_SECRET NUXT_HMAC_SESSION_KEY NUXT_INTERNAL_WORKER_HMAC_KEY; do
    sed -i.bak "s|^$k=.*|$k=$(openssl rand -base64 48 | tr -d '\n')|" .env
  done
  rm -f .env.bak
  CREATED_ENV=1
fi
exported=$(export -p)
set -a; . ./.env; set +a
eval "$exported"
DB_URL="${DATABASE_URL}"
AZMON="${NUXT_AZURE_MONITOR_ENDPOINT}"

if npm run -s dev:stack:status 2>/dev/null | tail -n +2 | grep -q .; then
  echo "A dev stack is already running; stop it first (npm run dev:stack:down)." >&2
  exit 1
fi
step "dev:stack"
STARTED_STACK=1
if ! npm run -s dev:stack; then
  for c in $(docker ps -a --filter status=exited --filter "name=${CW_WORKER_NAME:-tokenscope}-" --format '{{.Names}}'); do
    echo "--- $c"; docker logs --tail 30 "$c" 2>&1
  done
  exit 1
fi
step "db:migrate"
npm run -s db:migrate > /dev/null
step "db:seed"
npm run -s db:seed > /dev/null
step "dev server"
PORT="$PORT" setsid nohup npm run -s dev > "$LOG" 2>&1 &
DEV_PID=$!
for i in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/health" || true)
  [ "$code" = 200 ] && break
  kill -0 "$DEV_PID" 2>/dev/null || { echo "dev server exited"; tail -40 "$LOG"; exit 1; }
  sleep 2
done
[ "$code" = 200 ] || { echo "app never answered /api/health"; tail -40 "$LOG"; exit 1; }
echo "    app healthy"

q() { node -e "
const postgres = require('postgres').default; const sql = postgres(process.argv[1], { max: 1 });
sql.unsafe(process.argv[2]).then((r) => { process.stdout.write(String(r[0].n)); return sql.end() })
  .catch((e) => { console.error(e.message); process.exit(1) })" "$DB_URL" "$1"; }
RECORDS="select count(*)::int as n from attribution_record"
TOKENS="select coalesce(sum(total_tokens), 0)::bigint as n from attribution_aggregate"

step "baseline"
npm run -s worker -- aggregate-rollup > /dev/null
attr0=$(q "$RECORDS"); tok0=$(q "$TOKENS")
echo "    attribution_record=$attr0 aggregate tokens=$tok0"

step "telemetry store health"
curl -sf "$AZMON/v1/health" > /dev/null
step "emit:data"
npm run -s emit:data | tail -1
for w in azure-monitor-read aggregate-rollup usage-rollup; do
  step "worker $w"
  npm run -s worker -- "$w" > /dev/null
done

step "assert"
attr=$(q "$RECORDS"); tok=$(q "$TOKENS")
echo "    attribution_record=$attr aggregate tokens=$tok"
[ "$attr" -gt "$attr0" ] || { echo "FAIL: emitted telemetry was not attributed"; exit 1; }
[ "$tok" -gt "$tok0" ] || { echo "FAIL: attributed telemetry did not reach the aggregates"; exit 1; }
curl -sf "http://127.0.0.1:$PORT/api/v1/meta/build" > /dev/null

step "phone-width reflow"
npx tsx scripts/seed-demo-homepage.ts > /dev/null
BASE_URL="http://127.0.0.1:$PORT" node tests/smoke/phone-reflow.mjs
echo "OK: local stack smoke passed"
