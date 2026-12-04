#!/usr/bin/env bash
set -uo pipefail

RG="${AZURE_RESOURCE_GROUP:?AZURE_RESOURCE_GROUP is required}"
VNET_EXPECTED="${VNET_NAME_EXPECTED:-vnet-tokenscope-example}"
ACA_EXPECTED="${ACA_ENV_NAME_EXPECTED:-cae-tokenscope-dev-wus3}"

az config set extension.use_dynamic_install=yes_without_prompt --only-show-errors 2>/dev/null || true

QUERY_ERRORS=()

run_az() {
  local __var="$1" __fallback="$2"; shift 2; [ "$1" = "--" ] && shift
  local out errfile err
  errfile=$(mktemp)
  if out=$(az "$@" 2>"$errfile"); then
    printf -v "$__var" '%s' "$out"
  else
    err=$(head -c 300 "$errfile")
    if grep -qiE "ResourceGroupNotFound|SubscriptionNotFound" "$errfile" \
       || ! grep -qiE "NotFound|could not be found|does not exist" "$errfile"; then
      QUERY_ERRORS+=("\`az $1 $2 …\` failed: ${err}")
    fi
    printf -v "$__var" '%s' "$__fallback"
  fi
  rm -f "$errfile"
}

run_az VNET_FOUND "" -- network vnet list -g "$RG" --query "[?name=='${VNET_EXPECTED}'] | [0].name" -o tsv --only-show-errors
run_az VNET_ALL "" -- network vnet list -g "$RG" --query "[].name" -o tsv --only-show-errors
run_az PE_RECORDS "[]" -- network private-endpoint list -g "$RG" --query "[].customDnsConfigs[].{fqdn:fqdn, ip:ipAddresses[0]}" -o json --only-show-errors
run_az ACA_ENV "null" -- containerapp env show -g "$RG" -n "$ACA_EXPECTED" --query "{domain:properties.defaultDomain, ip:properties.staticIp}" -o json --only-show-errors

ACA_DOMAIN=$(echo "$ACA_ENV" | jq -r '.domain // empty' 2>/dev/null || echo "")
ACA_IP=$(echo "$ACA_ENV" | jq -r '.ip // empty' 2>/dev/null || echo "")
PE_COUNT=$(echo "$PE_RECORDS" | jq 'length' 2>/dev/null || echo 0)

zone_and_record() {
  local fqdn="$1"
  case "$fqdn" in
    *.vault.azure.net)              echo "privatelink.vaultcore.azure.net|${fqdn%.vault.azure.net}" ;;
    *.postgres.database.azure.com)  echo "privatelink.postgres.database.azure.com|${fqdn%.postgres.database.azure.com}" ;;
    *.redis.cache.windows.net)      echo "privatelink.redis.cache.windows.net|${fqdn%.redis.cache.windows.net}" ;;
    *.azurecr.io)                   echo "privatelink.azurecr.io|${fqdn%.azurecr.io}" ;;
    *)                              echo "UNKNOWN — match by suffix|$fqdn" ;;
  esac
}

echo "## IT network-team handoff (send to Tricia)"
echo
echo "RG: \`$RG\` · generated from live state $(date -u +%Y-%m-%dT%H:%MZ 2>/dev/null || true)"
echo

if [ ${#QUERY_ERRORS[@]} -gt 0 ]; then
  echo "### ⚠ QUERY FAILURES — report is INCOMPLETE, do not send until resolved"
  echo
  for e in "${QUERY_ERRORS[@]}"; do echo "- $e"; done
  echo
fi

echo "### 1. VNet — create hub peerings + link the four central privatelink zones to it"
echo
if [ -n "$VNET_FOUND" ]; then
  echo "- **VNet:** \`${VNET_FOUND}\`"
elif [ -n "$VNET_ALL" ]; then
  echo "- ⚠ Expected VNet \`${VNET_EXPECTED}\` NOT found. VNets present in the RG: $(echo "$VNET_ALL" | tr '\n' ' ')— check the deploy log before sending."
else
  echo "- ⚠ No VNet found in the RG — check the deploy log."
fi
echo "- Please ALSO link \`privatelink.azurecr.io\` to the **enterprise GitHub runner's network** (ubuntu-latest-azureuswest3-4core) — image push happens from the runner and must resolve the ACR private endpoint."
echo

echo "### 2. A records to create in the central privatelink zones (your-subscription / rg-hub-network-example)"
echo
if [ "$PE_COUNT" -gt 0 ]; then
  echo "| Zone | Record name | IP | (resolves) |"
  echo "|---|---|---|---|"
  echo "$PE_RECORDS" | jq -r '.[] | "\(.fqdn)\t\(.ip)"' | while IFS=$'\t' read -r fqdn ip; do
    zr=$(zone_and_record "$fqdn"); zone="${zr%%|*}"; rec="${zr##*|}"
    echo "| \`$zone\` | \`$rec\` | \`$ip\` | $fqdn |"
  done
  echo
  echo "> Note the ACR **data endpoint** row (record \`crtokenscopeexample.westus3.data\`): it is a multi-label record INSIDE \`privatelink.azurecr.io\`, not a separate zone. Both ACR records are needed or \`docker push\` fails mid-upload."
else
  echo "_No private endpoints found${QUERY_ERRORS:+ (see query failures above)} — check the deploy log._"
fi
echo

echo "### 3. ACA-env private DNS zone — create in the same central RG, with records + VNet links"
echo
if [ -n "$ACA_DOMAIN" ]; then
  echo "- **Zone to create:** \`${ACA_DOMAIN}\`"
  echo "- **Records:** \`*\` and \`@\` → A \`${ACA_IP}\` (TTL 300)"
  echo "- **VNet links:** the app VNet above AND the enterprise runner network (deploys health-check the internal FQDN from the runner)."
elif [ ${#QUERY_ERRORS[@]} -gt 0 ]; then
  echo "_ACA environment state unknown — resolve the query failures above first._"
else
  echo "_ACA environment not provisioned yet — EXPECTED on the first apply. Re-run infra.yml after IT wires section 1+2; this section will then populate._"
fi
