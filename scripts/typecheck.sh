#!/usr/bin/env bash
# why(invariant): the heap cap goes first so a NODE_OPTIONS from the environment overrides it
set -euo pipefail

export NODE_OPTIONS="--max-old-space-size=4096 ${NODE_OPTIONS:-}"
npx nuxt prepare
exec npx vue-tsc --noEmit "$@"
