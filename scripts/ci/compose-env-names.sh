#!/usr/bin/env bash
set -euo pipefail

case "${ENVIRONMENT:-}" in
  sandbox|staging|production) REGION_SHORT="aue" ;;
  dev)                        REGION_SHORT="wus3" ;;
  *) echo "::error::Invalid environment: '${ENVIRONMENT:-}' (must be sandbox, dev, staging, or production)"; exit 1 ;;
esac

if [ "$ENVIRONMENT" = "dev" ]; then
  if [ -n "${RG_OVERRIDE:-}" ] && ! [[ "$RG_OVERRIDE" =~ ^[A-Za-z0-9_().-]{0,89}[A-Za-z0-9_()-]$ ]]; then
    echo "::error::AZURE_RESOURCE_GROUP var is not a valid resource group name (1-90 letters, digits, '_', '(', ')', '-', '.'; it cannot end with '.')."
    exit 1
  fi
  AZURE_RESOURCE_GROUP="${RG_OVERRIDE:-rg-tokenscope-example}"
else
  if [ -n "${RG_OVERRIDE:-}" ]; then
    echo "::warning::AZURE_RESOURCE_GROUP var ('${RG_OVERRIDE}') is only honored for environment=dev — ignoring it for ${ENVIRONMENT}."
  fi
  AZURE_RESOURCE_GROUP="rg-tokenscope-${ENVIRONMENT}-aue"
fi

OUT="${GITHUB_ENV:-/dev/stdout}"
{
  echo "ENVIRONMENT=${ENVIRONMENT}"
  echo "REGION_SHORT=${REGION_SHORT}"
  echo "AZURE_RESOURCE_GROUP=${AZURE_RESOURCE_GROUP}"
  echo "CONTAINER_APP_NAME=ca-tokenscope-${ENVIRONMENT}-${REGION_SHORT}"
  echo "ACR_NAME=crtokenscope${ENVIRONMENT}${REGION_SHORT}"
  echo "IMAGE_NAME=tokenscope"
  echo "VNET_NAME_EXPECTED=$([ "$ENVIRONMENT" = "dev" ] && echo 'vnet-tokenscope-example' || echo "vnet-tokenscope-${ENVIRONMENT}-${REGION_SHORT}")"
} >> "$OUT"
echo "::notice::Names composed for ${ENVIRONMENT}: RG=${AZURE_RESOURCE_GROUP}, region=${REGION_SHORT}"
