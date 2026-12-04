#!/usr/bin/env bash
set -euo pipefail

ENVIRONMENT="${1:-sandbox}"
TAG_INPUT="${2:-}"

case "$ENVIRONMENT" in
  sandbox|staging|production) ;;
  *) echo "::error:: invalid environment '$ENVIRONMENT' (sandbox|staging|production)"; exit 1 ;;
esac

TAG="$TAG_INPUT"
if [ -z "$TAG" ]; then TAG="$(git rev-parse --short HEAD)"; fi
if ! printf '%s' "$TAG" | grep -Eq '^[a-zA-Z0-9._-]+$'; then
  echo "::error:: invalid tag '$TAG' (must match ^[a-zA-Z0-9._-]+\$)"; exit 1
fi

RG="rg-tokenscope-${ENVIRONMENT}-aue"
APP="ca-tokenscope-${ENVIRONMENT}-aue"
ACR="crtokenscope${ENVIRONMENT}aue"
IMG="tokenscope"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! az account show >/dev/null 2>&1; then
  echo "Not logged in. Run:  az login   (then: az account set --subscription <sub>)" >&2
  exit 1
fi
SUB_NAME="$(az account show --query name -o tsv)"
SUB_ID="$(az account show --query id -o tsv)"

echo "──────────────────────────────────────────────────────────────"
echo " Deploy image  →  ${ENVIRONMENT}"
echo "   subscription : ${SUB_NAME} (${SUB_ID})"
echo "   resource grp : ${RG}"
echo "   container app: ${APP}"
echo "   registry     : ${ACR}.azurecr.io"
echo "   image        : ${IMG}:${TAG}  (+ :latest)"
echo "──────────────────────────────────────────────────────────────"

if [ "${DEPLOY_YES:-}" != "1" ]; then
  read -r -p "Proceed? [y/N] " ans
  case "$ans" in y|Y|yes|YES) ;; *) echo "aborted."; exit 0 ;; esac
fi

PREV_REVISION="$(az containerapp show --name "$APP" --resource-group "$RG" \
  --query "properties.latestReadyRevisionName" -o tsv 2>/dev/null || echo "")"
echo "Previous healthy revision: ${PREV_REVISION:-none (first deploy)}"

echo "▶ az acr build (server-side)…"
az acr build --registry "$ACR" \
  --image "${IMG}:${TAG}" \
  --image "${IMG}:latest" \
  --file "${REPO_ROOT}/Dockerfile" \
  "${REPO_ROOT}"

echo "▶ rolling ${APP} → ${IMG}:${TAG}…"
az containerapp update --name "$APP" --resource-group "$RG" \
  --image "${ACR}.azurecr.io/${IMG}:${TAG}" >/dev/null

FQDN="$(az containerapp show --name "$APP" --resource-group "$RG" \
  --query "properties.configuration.ingress.fqdn" -o tsv)"
echo "▶ verifying https://${FQDN}/api/health …"
ok=0
for i in 1 2 3 4 5; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://${FQDN}/api/health" || true)"
  if [ "$code" = "200" ]; then echo "✓ health 200 (attempt ${i})"; ok=1; break; fi
  echo "  attempt ${i}: HTTP ${code} — retrying in 30s…"; sleep 30
done

if [ "$ok" != "1" ]; then
  echo "::error:: health check failed after 5 attempts" >&2
  if [ -n "$PREV_REVISION" ]; then
    echo "↩ rolling back to ${PREV_REVISION}…"
    CUR="$(az containerapp show --name "$APP" --resource-group "$RG" \
      --query "properties.latestRevisionName" -o tsv 2>/dev/null || echo "")"
    if [ -n "$CUR" ] && [ "$CUR" != "$PREV_REVISION" ]; then
      az containerapp revision deactivate --name "$APP" --resource-group "$RG" --revision "$CUR" || true
    fi
    az containerapp revision activate --name "$APP" --resource-group "$RG" --revision "$PREV_REVISION" || true
    echo "↩ rollback complete — previous revision reactivated"
  fi
  exit 1
fi

echo "✅ deployed: https://${FQDN}  (${IMG}:${TAG})"
