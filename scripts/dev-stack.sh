#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

cmd="${1:-up}"

compose=(docker compose -f docker-compose.yml)
if [ -n "${CW_NETWORK:-}" ]; then
  compose+=(-f docker-compose.cw.yml)
fi

case "$cmd" in
  up)
    echo "Starting TokenScope dev stack${CW_NETWORK:+ on cw network $CW_NETWORK}..."
    "${compose[@]}" up -d --build --remove-orphans --wait
    echo ""
    echo "Stack:"
    "${compose[@]}" ps
    echo ""
    echo "Next: npm run dev (binds 0.0.0.0:3450)"
    ;;
  down)
    echo "Stopping TokenScope dev stack..."
    "${compose[@]}" down --remove-orphans
    ;;
  status)
    "${compose[@]}" ps
    ;;
  *)
    echo "usage: $0 [up|down|status]" >&2
    exit 64
    ;;
esac
