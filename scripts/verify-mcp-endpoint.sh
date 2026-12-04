#!/usr/bin/env bash
set -euo pipefail

BASE_URL=""
EXPECT_ORIGIN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --expect-origin)
      [ $# -ge 2 ] || { echo "--expect-origin needs a value" >&2; exit 2; }
      EXPECT_ORIGIN="${2%/}"
      shift 2
      ;;
    -*)
      echo "unknown option: $1" >&2
      exit 2
      ;;
    *)
      BASE_URL="$1"
      shift
      ;;
  esac
done
BASE_URL="${BASE_URL:-${MCP_VERIFY_BASE_URL:-}}"
if [ -z "$BASE_URL" ]; then
  echo "usage: $0 <base-url> [--expect-origin <url>]" >&2
  echo "       e.g. $0 https://tokenscope.example.com" >&2
  exit 2
fi
BASE_URL="${BASE_URL%/}"
MCP_URL="$BASE_URL/api/v1/mcp"

echo "→ probing $MCP_URL (no credential)"

BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

set +e
HEADERS="$(
  curl -sS -m 30 -o "$BODY_FILE" -D - -w '\n__STATUS__=%{http_code}\n' \
    -X POST "$MCP_URL" \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-mcp-endpoint","version":"1.0.0"}}}' \
    2>/tmp/verify-mcp-curl-err.$$
)"
CURL_RC=$?
set -e
CURL_ERR="$(cat "/tmp/verify-mcp-curl-err.$$" 2>/dev/null || true)"
rm -f "/tmp/verify-mcp-curl-err.$$"

STATUS="$(printf '%s' "$HEADERS" | sed -n 's/^__STATUS__=//p' | tail -1)"
BODY="$(cat "$BODY_FILE")"

if [ "$CURL_RC" -ne 0 ]; then
  echo "✗ FAIL — curl exited $CURL_RC talking to $MCP_URL: ${CURL_ERR:-(no stderr)}" >&2
  echo "         Treating a transport error as a failure, never as a pass." >&2
  exit 1
fi
if [ -z "$STATUS" ] || [ "$STATUS" = "000" ]; then
  echo "✗ FAIL — no HTTP response from $MCP_URL (unreachable from this network)." >&2
  echo "         Run this from a network that can reach the target." >&2
  exit 1
fi

case "$STATUS" in
  401)
    # why(invariant): the trailing || true keeps a grep miss from aborting under set -e before the no-pointer diagnostic
    POINTER="$(printf '%s' "$HEADERS" \
      | grep -i 'www-authenticate:' \
      | sed -n 's/.*resource_metadata="\([^"]*\)".*/\1/p' | tail -1 || true)"
    if [ -z "$POINTER" ]; then
      echo "✗ FAIL — 401 with no quoted resource_metadata pointer." >&2
      echo "         An MCP client cannot discover the OAuth flow from this response." >&2
      printf '%s\n' "$HEADERS" >&2
      exit 1
    fi
    if ! printf '%s' "$POINTER" \
      | grep -Eq '^https?://[^/[:space:]@?#]+/\.well-known/oauth-protected-resource$'; then
      echo "✗ FAIL — resource_metadata is not a clean absolute RFC 9728 metadata URL: $POINTER" >&2
      echo "         Expected scheme://authority/.well-known/oauth-protected-resource" >&2
      echo "         with no userinfo, query or fragment." >&2
      exit 1
    fi
    POINTER_ORIGIN="$(printf '%s' "$POINTER" | sed -E 's|^(https?://[^/]+).*|\1|')"
    WANT_ORIGIN="${EXPECT_ORIGIN:-$BASE_URL}"
    if [ "$POINTER_ORIGIN" != "$WANT_ORIGIN" ]; then
      echo "✗ FAIL — OAuth discovery points at the wrong origin." >&2
      echo "         advertised: $POINTER_ORIGIN" >&2
      echo "         expected:   $WANT_ORIGIN" >&2
      echo "         A client following this OAuths against an origin you did not probe." >&2
      echo "         If that is intended (probing a backend FQDN behind a pinned" >&2
      echo "         APP_PUBLIC_ORIGIN), re-run with --expect-origin $POINTER_ORIGIN" >&2
      exit 1
    fi
    echo "✓ PASS — 401 with an RFC 9728 pointer to $POINTER"
    echo "         Transport reachable, Host accepted, OAuth discovery advertised."
    exit 0
    ;;
  403)
    if printf '%s' "$BODY" | grep -qi 'invalid host header'; then
      echo "✗ FAIL — the deployment's Host is NOT in the MCP allowlist." >&2
      echo "         Body: $BODY" >&2
      echo "         This is the dev-outage signature: a fronting proxy is rewriting" >&2
      echo "         Host to a value the app does not recognise as itself. See" >&2
      echo "         server/utils/public-url.ts selfAddressableHosts()." >&2
      exit 1
    fi
    echo "✗ FAIL — 403 from the MCP endpoint: $BODY" >&2
    exit 1
    ;;
  *)
    echo "✗ FAIL — unexpected status $STATUS from $MCP_URL" >&2
    echo "         Body: $BODY" >&2
    exit 1
    ;;
esac
