#!/usr/bin/env bash
# why(perf): heap cap of 4096 MB; the Nitro bundle needs more than the 2 GB default on a 10 GB host
set -euo pipefail

export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=4096"
exec npx nuxt build "$@"
