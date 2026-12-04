#!/usr/bin/env bash
# why(invariant): ${@:-...} stays unquoted so the default scope list expands word-wise
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/parity-capture.mjs ${@:-region cost-centres finance}
