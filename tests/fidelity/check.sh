#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

failed=0

echo "[fidelity] criterion 1: no raw hex literals in app/components/ + app/pages/..."
ALLOWLIST_REGEX='#(?:DCFCE7|166534|FEF3C7|92400E|FEE2E2|991B1B|FBBF24|F87171|1f4ea3|0b7290|4a2161|b50848)'
if grep -rEn '#[0-9a-fA-F]{6}\b' app/components app/pages 2>/dev/null \
   | grep -vE 'rgba|brand-|carbon|cloud|calm|paper|rag-' \
   | grep -viE "${ALLOWLIST_REGEX}" \
   > /tmp/fidelity-hex.txt
then
  if [ -s /tmp/fidelity-hex.txt ]; then
    echo "FAIL — raw hex literals found:"
    cat /tmp/fidelity-hex.txt
    failed=1
  fi
fi

echo "[fidelity] criterion 4: pages use atoms, not inline card class..."
if grep -rEn 'class="card[^a-z]' app/pages 2>/dev/null > /tmp/fidelity-cards.txt; then
  if [ -s /tmp/fidelity-cards.txt ]; then
    echo "FAIL — inline card class found in pages:"
    cat /tmp/fidelity-cards.txt
    failed=1
  fi
fi

if [ "$failed" -eq 0 ]; then
  echo "[fidelity] OK — criteria 1 + 4 pass (2 + 3 are manual)."
else
  exit 1
fi
