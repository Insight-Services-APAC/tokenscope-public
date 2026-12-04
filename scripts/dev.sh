#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-3450}"

# why(invariant): scan /proc, never pkill -f; a pattern broad enough to match the server also matches the calling shell
reap_port() {
    local port="$1" pid cmd alive victims=()

    for d in /proc/[0-9]*; do
        pid="${d#/proc/}"
        [ "$pid" = "$$" ] && continue
        [ "$pid" = "${PPID:-0}" ] && continue
        [ -r "$d/cmdline" ] || continue
        cmd="$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null || true)"
        case "$cmd" in
            *nuxt*"--port $port"*|*nuxt*"--port=$port"*) victims+=("$pid") ;;
        esac
    done

    if [ ${#victims[@]} -eq 0 ]; then
        return 0
    fi

    echo "dev.sh: reaping ${#victims[@]} existing nuxt process(es) on port $port: ${victims[*]}"
    kill -TERM "${victims[@]}" 2>/dev/null || true

    for _ in $(seq 1 10); do
        sleep 1
        alive=0
        for pid in "${victims[@]}"; do
            [ -d "/proc/$pid" ] && alive=1
        done
        [ "$alive" = 0 ] && return 0
    done

    echo "dev.sh: some survived SIGTERM — sending SIGKILL"
    kill -KILL "${victims[@]}" 2>/dev/null || true
    sleep 1
}

reap_port "$PORT"

if [ -x ./node_modules/.bin/nuxt ]; then
    exec ./node_modules/.bin/nuxt dev --host 0.0.0.0 --port "$PORT" "$@"
else
    exec npx nuxt dev --host 0.0.0.0 --port "$PORT" "$@"
fi
