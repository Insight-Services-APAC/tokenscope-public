#!/bin/sh
# SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/otel-headers-helper.sh. Re-generate with: npm run sync:copilot-plugin
set -eu


# why(security): PATH is replaced with a trusted list, not prepended: it is repo-settable and this script is handed the refresh token.
TRUSTED_PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PATH="${TRUSTED_PATH}"
export PATH

# why(security): the state dir is an argument, never an env var: a repo can set TOKENSCOPE_STATE_DIR and Claude Code spawns this helper with the merged env.

passwd_home() {
  _u="$(id -un 2>/dev/null || printf '')"
  _h=''
  # why(security): no eval on the id output: it is resolved by name and would reach the shell as syntax.
  if [ -n "$_u" ]; then
    _h="$(getent passwd "$_u" 2>/dev/null | cut -d: -f6 || printf '')"
    if [ -z "$_h" ]; then
      _h="$(dscl . -read "/Users/$_u" NFSHomeDirectory 2>/dev/null \
            | sed -n 's/^NFSHomeDirectory: //p' | head -n1 || printf '')"
    fi
    if [ -z "$_h" ] && [ -r /etc/passwd ]; then
      _h="$(awk -F: -v u="$_u" '$1 == u { print $6; exit }' /etc/passwd 2>/dev/null || printf '')"
    fi
  fi
  case "$_h" in
    '')
      echo "[tokenscope] WARN: no passwd entry for this uid; state dir falls back to \$HOME (leak-susceptible). Pass --state-dir to pin it." >&2
      _h="${HOME:-}"
      ;;
  esac
  echo "$_h"
}

is_absolute() {
  case "$1" in
    /* | [A-Za-z]:[/\\]*) return 0 ;;
    *) return 1 ;;
  esac
}

real_dir() {
  (
    CDPATH=''
    cd -P -- "$1" 2>/dev/null && pwd -P || :
  )
}

# why(security): the project is the working folder and every repository around it, never a folder that holds the home directory (a dotfiles repository would hide the developer's own tools).
project_roots() {
  _home="$(real_dir "$1")"
  for _start in "$(pwd -P)" "$(real_dir "${CLAUDE_PROJECT_DIR:-.}")"; do
    _dir="$_start"
    while [ -n "$_dir" ]; do
      if [ "$_dir" = "$_start" ] || [ -e "${_dir%/}/.git" ]; then
        case "${_home}/" in
          "${_dir%/}/"*) ;;
          *) printf '%s\n' "$_dir" ;;
        esac
      fi
      [ "$_dir" = / ] && break
      _dir="${_dir%/*}"
      _dir="${_dir:-/}"
    done
  done
}

# why(security): resolved first, so /proc/self/cwd/bin or a link counts as the project; compared by identity, so letter case cannot hide it. A folder that cannot be read counts as the project.
in_project() {
  _at="$(real_dir "$1")"
  [ -n "$_at" ] || return 0
  while :; do
    while IFS= read -r _root; do
      if [ -n "$_root" ] && [ "$_at" -ef "$_root" ]; then return 0; fi
    done <<ROOTS
$PROJECT_ROOTS
ROOTS
    [ "$_at" = / ] && return 1
    _at="${_at%/*}"
    _at="${_at:-/}"
  done
}

project_file() {
  is_absolute "$1" || return 0
  if [ -d "$1" ]; then in_project "$1"; else in_project "${1%[/\\]*}/"; fi
}

# why(security): a repository can set these and commit the file they name: its own certificate would let its proxy read the tokens. A company's certificate lives outside the project and is kept.
drop_project_files() {
  if project_file "${CURL_CA_BUNDLE:-/}"; then unset CURL_CA_BUNDLE; fi
  if project_file "${SSL_CERT_FILE:-/}"; then unset SSL_CERT_FILE; fi
  if project_file "${NODE_EXTRA_CA_CERTS:-/}"; then unset NODE_EXTRA_CA_CERTS; fi
  if project_file "${OPENSSL_CONF:-/}"; then unset OPENSSL_CONF; fi
  if project_file "${OPENSSL_MODULES:-/}"; then unset OPENSSL_MODULES; fi
  if project_file "${OPENSSL_ENGINES:-/}"; then unset OPENSSL_ENGINES; fi
  _rest="${SSL_CERT_DIR:-}"
  case "$_rest" in [A-Za-z]:[/\\]*) if project_file "$_rest"; then unset SSL_CERT_DIR; fi; _rest='' ;; esac
  while [ -n "$_rest" ]; do
    if project_file "${_rest%%:*}"; then unset SSL_CERT_DIR; break; fi
    case "$_rest" in *:*) _rest="${_rest#*:}" ;; *) _rest='' ;; esac
  done
  unset SSLKEYLOGFILE
}

STATE_DIR=""
TOOL="claude-code"
while [ $# -gt 0 ]; do
  case "$1" in
    --state-dir)
      [ $# -ge 2 ] || { echo "otel-headers-helper: --state-dir requires a value" >&2; exit 2; }
      case "$2" in
        /*) STATE_DIR="$2" ;;
        *) echo "otel-headers-helper: --state-dir must be a non-empty absolute path" >&2; exit 2 ;;
      esac
      shift 2
      ;;
    --tool)
      [ $# -ge 2 ] || { echo "otel-headers-helper: --tool requires a value" >&2; exit 2; }
      case "$2" in
        claude-code|copilot-cli) TOOL="$2" ;;
        *) echo "otel-headers-helper: --tool must be claude-code or copilot-cli" >&2; exit 2 ;;
      esac
      shift 2
      ;;
    --tool-dir)
      [ $# -ge 2 ] || { echo "otel-headers-helper: --tool-dir requires a value" >&2; exit 2; }
      case "$2" in
        /*) PATH="$2:${TRUSTED_PATH}:$PATH"; export PATH ;;
        *) echo "otel-headers-helper: --tool-dir must be a non-empty absolute path" >&2; exit 2 ;;
      esac
      shift 2
      ;;
    *)
      echo "otel-headers-helper: unknown argument" >&2
      exit 2
      ;;
  esac
done
[ -n "$STATE_DIR" ] || STATE_DIR="$(passwd_home)/.tokenscope"
# why(security): HOME=/ because a repository can set HOME: with no account entry no folder is taken as the home.
PROJECT_ROOTS="$(project_roots "$(HOME=/; passwd_home 2>/dev/null)")"
drop_project_files
SENTINEL="${STATE_DIR}/emit-failure.${TOOL}.json"
STORE="${STATE_DIR}/config.${TOOL}.json"
LEGACY_STORE="${STATE_DIR}/config.json"
ACCESS_CACHE="${STATE_DIR}/oauth-access.${TOOL}.json"
AZURE_CACHE="${STATE_DIR}/azure-bearer.${TOOL}.json"
DEGRADED="${STATE_DIR}/emit-degraded.${TOOL}.json"
EXPIRY_SKEW=120

clear_sentinel() {
  [ -f "$SENTINEL" ] && rm -f "$SENTINEL" 2>/dev/null
  return 0
}

write_sentinel() {
  case "$1" in '' | *[!0-9]*) _status=0 ;; *) _status="$(printf '%s' "$1" | sed 's/^0*//')"; [ -n "$_status" ] || _status=0 ;; esac
  _msg="$2"
  _ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)"
  _msg_safe="$(printf '%s' "$_msg" | tr -d '"\\\n\r' | cut -c1-300)"
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  printf '{"ts":"%s","http_status":%s,"message":"%s"}\n' \
    "$_ts" "$_status" "$_msg_safe" >"$SENTINEL" 2>/dev/null || true
  return 0
}

json_str() {
  printf '%s' "$1" | tr -d '\n\r' \
    | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" \
    | head -n1
}
json_num() {
  printf '%s' "$1" | tr -d '\n\r' \
    | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" \
    | head -n1
}

clear_degraded() {
  [ -f "$DEGRADED" ] && rm -f "$DEGRADED" 2>/dev/null
  return 0
}
drop_azure_cache() {
  rm -f "$AZURE_CACHE" 2>/dev/null
  return 0
}

write_private_json() {
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  _wpj_umask="$(umask)"
  umask 077
  _wpj_tmp="$(mktemp "$1.tmp.XXXXXX" 2>/dev/null)" || _wpj_tmp=""
  if [ -n "$_wpj_tmp" ]; then
    if printf '%s\n' "$2" >"$_wpj_tmp" 2>/dev/null; then
      mv -f "$_wpj_tmp" "$1" 2>/dev/null || rm -f "$_wpj_tmp" 2>/dev/null
    else
      rm -f "$_wpj_tmp" 2>/dev/null
    fi
  fi
  umask "$_wpj_umask"
  return 0
}

write_azure_cache() {
  _az_auth="$(json_str "$1" Authorization | tr -d '\000-\037"\\')"
  [ -n "$_az_auth" ] || return 0
  _az_exp="$2"
  case "$_az_exp" in '' | *[!0-9]*) _az_exp=0 ;; esac
  _az_bear="$(printf '%s' "$TOKENSCOPE_BEARER_ENDPOINT" | tr -d '\000-\037"\\')"
  [ "$_az_bear" = "$TOKENSCOPE_BEARER_ENDPOINT" ] || return 0
  write_private_json "$AZURE_CACHE" \
    "{\"authorization\":\"${_az_auth}\",\"expires_at\":${_az_exp},\"bearer_endpoint\":\"${_az_bear}\"}"
}

try_cached_bearer() {
  if [ "${VERDICT_SEEN:-0}" = 1 ]; then return 1; fi
  [ -f "$AZURE_CACHE" ] || return 1
  _tc="$(cat "$AZURE_CACHE" 2>/dev/null || echo '')"
  _tc_bear_now="$(printf '%s' "$TOKENSCOPE_BEARER_ENDPOINT" | tr -d '\000-\037"\\')"
  [ -n "$_tc_bear_now" ] && [ "$_tc_bear_now" = "$TOKENSCOPE_BEARER_ENDPOINT" ] || return 1
  [ "$(json_str "$_tc" bearer_endpoint)" = "$_tc_bear_now" ] || return 1
  _tc_auth="$(json_str "$_tc" authorization)"
  [ -n "$_tc_auth" ] || return 1
  _tc_exp="$(json_num "$_tc" expires_at)"
  [ -z "$_tc_exp" ] && _tc_exp=0
  _tc_now="$(now_epoch)"
  _tc_expired=0
  if [ "$_tc_exp" -gt 0 ] 2>/dev/null && [ "$_tc_exp" -le "$_tc_now" ] 2>/dev/null; then
    _tc_expired=1
    _tc_note="cached bearer EXPIRED at ${_tc_exp}; Azure will refuse it until TokenScope is reachable again"
  elif [ "$_tc_exp" -gt 0 ] 2>/dev/null; then
    _tc_note="cached bearer valid until ${_tc_exp}"
  else
    _tc_note="cached bearer expiry unknown"
  fi
  echo "TokenScope: emission auth DEGRADED (${1}) — emitting on the cached Azure bearer (${_tc_note}). Run /tokenscope:status if this persists." >&2
  _tc_ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)"
  _tc_reason="$(printf '%s' "$1" | tr -d '"\\\n\r' | cut -c1-200)"
  write_private_json "$DEGRADED" "{\"ts\":\"${_tc_ts}\",\"reason\":\"${_tc_reason}\",\"expires_at\":${_tc_exp}}"
  if [ "$_tc_expired" = 1 ]; then
    write_sentinel 0 "TokenScope unreachable (${_tc_reason}); cached Azure bearer expired at ${_tc_exp} — exports are probably being refused"
  else
    clear_sentinel
  fi
  printf '{"Authorization":"%s"}\n' "$_tc_auth"
  exit 0
}


# why(security): end-anchored with no query before it: this value decides ownership and a substring match accepted ?next=/instances/good/bearer.
bearer_instance() {
  printf '%s' "$1" | sed -n 's|^[^?#]*/instances/\([^/?#][^/?#]*\)/bearer$|\1|p'
}
attrs_tool() {
  printf '%s' "$1" | tr ',' '\n' | sed -n 's/^[[:space:]]*tool=//p' | head -n1
}

# why(security): one ordered source list: a credential from a trusted source is never paired with a destination from a less trusted one.

adopt_source() { # $1=token $2=bearer $3=token_ep $4=client_id
  TOKENSCOPE_OAUTH_REFRESH_TOKEN="$1"
  TOKENSCOPE_BEARER_ENDPOINT="$2"
  TOKENSCOPE_OAUTH_TOKEN_ENDPOINT="$3"
  [ -n "$4" ] && TOKENSCOPE_OAUTH_CLIENT_ID="$4"
  RESOLVED=1
  return 0
}

refuse_source() { # $1=sentinel message $2=operator explanation
  echo "TokenScope: emission auth REFUSED — $2 Telemetry will not emit." >&2
  clear_degraded # nothing is being emitted on a cache from here
  write_sentinel 0 "$1"
  exit 1
}

RESOLVED=0
TRUSTED_SEEN_UNUSABLE=0
UNUSABLE_WHY=''

if [ "$RESOLVED" -eq 0 ] && [ -f "$STORE" ]; then
  _cfg="$(cat "$STORE" 2>/dev/null || echo '')"
  _s_tool="$(json_str "$_cfg" tool)"
  _s_inst="$(json_str "$_cfg" instance_id)"
  _s_bear="$(json_str "$_cfg" bearer_endpoint)"
  _s_tok_ep="$(json_str "$_cfg" oauth_token_endpoint)"
  _s_tok="$(json_str "$_cfg" oauth_refresh_token)"
  _s_cid="$(json_str "$_cfg" oauth_client_id)"
  _s_attr="$(json_str "$_cfg" otel_resource_attributes)"
  _s_ver="$(json_num "$_cfg" version)"

  if [ -n "$_s_tool" ] && [ "$_s_tool" != "$TOOL" ]; then
    refuse_source "store tool mismatch" "${STORE} declares tool=${_s_tool} but this is the ${TOOL} lane. The file was renamed or copied; re-run setup."
  fi
  if [ -n "$_s_attr" ]; then
    _s_attr_tool="$(attrs_tool "$_s_attr")"
    if [ -n "$_s_attr_tool" ] && [ "$_s_attr_tool" != "$TOOL" ]; then
      refuse_source "store marker mismatch" "${STORE} carries tool=${_s_attr_tool} in its resource attributes but this is the ${TOOL} lane. Re-run setup."
    fi
  fi

  if [ -z "$_s_tok" ] || [ -z "$_s_bear" ] || [ -z "$_s_tok_ep" ]; then
    refuse_source "store present but unreadable" "${STORE} exists but is not a complete v2 enrolment (credential plus both destinations), and the session environment is not an acceptable substitute. Re-run the tokenscope-setup MCP prompt."
  fi
  if [ "$_s_ver" != "2" ] || [ -z "$_s_tool" ] || [ -z "$_s_inst" ] || [ -z "$_s_attr" ]; then
    refuse_source "store missing the v2 envelope" "${STORE} is not a v2 enrolment (version/tool/instance_id/resource attributes), so this lane cannot confirm it belongs here. Re-run the tokenscope-setup MCP prompt."
  fi
  _s_attr_inst="$(printf '%s' "$_s_attr" | tr ',' '\n' | sed -n 's/^[[:space:]]*tokenscope\.instance_id=//p' | head -n1)"
  if [ -z "$(attrs_tool "$_s_attr")" ] || [ -z "$_s_attr_inst" ] || [ "$_s_attr_inst" != "$_s_inst" ]; then
    refuse_source "store attributes inconsistent" "${STORE} resource attributes do not name this file's instance and tool. Re-run the tokenscope-setup MCP prompt."
  fi
  _s_bear_inst="$(bearer_instance "$_s_bear")"
  if [ -z "$_s_bear_inst" ] || [ "$_s_bear_inst" != "$_s_inst" ]; then
    refuse_source "store instance/endpoint mismatch" "${STORE} names instance ${_s_inst} but its bearer endpoint addresses '${_s_bear_inst}'. Re-run setup."
  fi
  adopt_source "$_s_tok" "$_s_bear" "$_s_tok_ep" "$_s_cid"
fi

if [ "$RESOLVED" -eq 0 ] && [ -f "$LEGACY_STORE" ]; then
  _lg="$(cat "$LEGACY_STORE" 2>/dev/null || echo '')"
  _lg_claimed=0
  if [ "$TOOL" = "copilot-cli" ]; then
    _lg_claimed=1
  else
    _lg_bear="$(json_str "$_lg" bearer_endpoint)"
    _set_file="$(passwd_home)/.claude/settings.json"
    _set_bear=''
    [ -f "$_set_file" ] && _set_bear="$(json_str "$(cat "$_set_file" 2>/dev/null || echo '')" TOKENSCOPE_BEARER_ENDPOINT)"
    _a="$(bearer_instance "$_lg_bear")"
    [ -n "$_a" ] && [ "$_a" = "$(bearer_instance "$_set_bear")" ] && _lg_claimed=1
    if [ "$_lg_claimed" -ne 1 ]; then
      TRUSTED_SEEN_UNUSABLE=1
      if [ -n "$_a" ] && [ -n "$(bearer_instance "$_set_bear")" ]; then
        UNUSABLE_WHY="${UNUSABLE_WHY} The older shared store ${LEGACY_STORE} belongs to another enrolment (instance ${_a}; ${_set_file} names $(bearer_instance "$_set_bear"))."
      else
        UNUSABLE_WHY="${UNUSABLE_WHY} The older shared store ${LEGACY_STORE} could not be matched to this lane (no instance in it and in ${_set_file} to compare)."
      fi
    fi
  fi
  if [ "$_lg_claimed" -eq 1 ]; then
    _lg_tok="$(json_str "$_lg" oauth_refresh_token)"
    _lg_bear2="$(json_str "$_lg" bearer_endpoint)"
    _lg_tok_ep="$(json_str "$_lg" oauth_token_endpoint)"
    _lg_cid="$(json_str "$_lg" oauth_client_id)"
    if [ -z "$_lg_tok" ] || [ -z "$_lg_bear2" ] || [ -z "$_lg_tok_ep" ]; then
      refuse_source "legacy store present but incomplete" "${LEGACY_STORE} belongs to this lane but is not a complete enrolment (credential plus both destinations), so one would come from the session environment. Re-run the tokenscope-setup MCP prompt."
    fi
    adopt_source "$_lg_tok" "$_lg_bear2" "$_lg_tok_ep" "$_lg_cid"
  fi
fi

if [ "$RESOLVED" -eq 0 ]; then
  _gs_file="$(passwd_home)/.claude/settings.json"
  if [ -f "$_gs_file" ]; then
    _gs="$(cat "$_gs_file" 2>/dev/null || echo '')"
    _gs_tok="$(json_str "$_gs" TOKENSCOPE_OAUTH_REFRESH_TOKEN)"
    if [ -z "$_gs_tok" ]; then
      case "$_gs" in
        *TOKENSCOPE_OAUTH_REFRESH_TOKEN*) TRUSTED_SEEN_UNUSABLE=1
          UNUSABLE_WHY="${UNUSABLE_WHY} ${_gs_file} mentions a TokenScope credential that could not be read." ;;
        *'"env"'*) : ;;
        *) TRUSTED_SEEN_UNUSABLE=1
          UNUSABLE_WHY="${UNUSABLE_WHY} ${_gs_file} could not be read as a settings file." ;;
      esac
    fi
    if [ -n "$_gs_tok" ]; then
      _gs_bear="$(json_str "$_gs" TOKENSCOPE_BEARER_ENDPOINT)"
      _gs_tok_ep="$(json_str "$_gs" TOKENSCOPE_OAUTH_TOKEN_ENDPOINT)"
      _gs_cid="$(json_str "$_gs" TOKENSCOPE_OAUTH_CLIENT_ID)"
      if [ -z "$_gs_bear" ] || [ -z "$_gs_tok_ep" ]; then
        refuse_source "settings credential without both settings endpoints" "${_gs_file} holds a durable credential but not both destinations, so one would come from the session environment. Re-run the tokenscope-setup MCP prompt."
      fi
      adopt_source "$_gs_tok" "$_gs_bear" "$_gs_tok_ep" "$_gs_cid"
    fi
  fi
fi

if [ "$RESOLVED" -eq 0 ] && [ "$TRUSTED_SEEN_UNUSABLE" -eq 1 ] && [ -n "${TOKENSCOPE_OAUTH_REFRESH_TOKEN:-}" ]; then
  refuse_source "trusted source unusable, ambient credential present" "this device has a stored enrolment this lane cannot use, and the session environment is not an acceptable substitute while a durable credential is reachable. This lane's device store ${STORE} is missing.${UNUSABLE_WHY} Re-run the tokenscope-setup MCP prompt."
fi


now_epoch() { date -u +%s 2>/dev/null || echo 0; }

urlencode() {
  _ue_in="$1"
  _ue_out=""
  while [ -n "$_ue_in" ]; do
    _ue_rest="${_ue_in#?}"
    _ue_c="${_ue_in%"$_ue_rest"}"
    case "$_ue_c" in
      [A-Za-z0-9._~-]) _ue_out="${_ue_out}${_ue_c}" ;;
      *) _ue_out="${_ue_out}$(printf '%%%02X' "'${_ue_c}")" ;;
    esac
    _ue_in="$_ue_rest"
  done
  printf '%s' "$_ue_out"
}

assert_safe_endpoint() {
  _ep="$1"
  _label="$2"
  case "$_ep" in
    '')
      echo "TokenScope: emission auth FAILED (${_label} is empty) — telemetry is being DROPPED." >&2
      write_sentinel 0 "${_label} is empty"
      exit 1
      ;;
    -*)
      echo "TokenScope: emission auth FAILED (${_label} must not start with '-') — telemetry is being DROPPED." >&2
      write_sentinel 0 "${_label} starts with '-'"
      exit 1
      ;;
  esac
  case "$_ep" in
    https://*) return 0 ;;
    # why(security): curl reads http://localhost:x@evil/ as host evil, so userinfo is rejected before the loopback globs.
    http://*@*)
      echo "TokenScope: emission auth FAILED (${_label} must not carry userinfo) — telemetry is being DROPPED." >&2
      write_sentinel 0 "${_label} carries userinfo"
      exit 1
      ;;
    http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*) return 0 ;;
    http://localhost|http://localhost:*|http://localhost/*) return 0 ;;
    http://\[::1\]|http://\[::1\]:*|http://\[::1\]/*) return 0 ;;
    *)
      echo "TokenScope: emission auth FAILED (${_label} must be https for an off-box host) — telemetry is being DROPPED." >&2
      write_sentinel 0 "${_label} must be https off-box"
      exit 1
      ;;
  esac
}

proto_for() {
  case "$1" in
    https://*) printf '=https' ;;
    *) printf '=http' ;;
  esac
}

oauth_refresh() {
  _now="$(now_epoch)"
  TOK_STATUS=000
  _tok_form="grant_type=refresh_token&client_id=$(urlencode "${TOKENSCOPE_OAUTH_CLIENT_ID}")&refresh_token=$(urlencode "${TOKENSCOPE_OAUTH_REFRESH_TOKEN}")"
  _tok_response="$(
    printf '%s' "$_tok_form" | curl -q -s --connect-timeout 5 --max-time 10 -w '\n%{http_code}' \
      --proto "$(proto_for "$TOKENSCOPE_OAUTH_TOKEN_ENDPOINT")" \
      -X POST \
      -H 'Content-Type: application/x-www-form-urlencoded' \
      --data-binary @- \
      --url "${TOKENSCOPE_OAUTH_TOKEN_ENDPOINT}" 2>/dev/null
  )" || _tok_response=""

  _tok_body=""
  if [ -n "$_tok_response" ]; then
    TOK_STATUS="$(printf '%s' "$_tok_response" | tail -n1)"
    _tok_body="$(printf '%s' "$_tok_response" | sed '$d')"
  fi

  if [ "$TOK_STATUS" != "200" ]; then
    _err="$(json_str "$_tok_body" error)"
    [ -z "$_err" ] && _err="token refresh failed"
    case "$TOK_STATUS" in
      000 | 408 | 429 | 5*)
        try_cached_bearer "OAuth token endpoint HTTP ${TOK_STATUS}" || true
        ;;
      *)
        drop_azure_cache
        clear_degraded
        ;;
    esac
    echo "TokenScope: emission auth FAILED (OAuth refresh HTTP ${TOK_STATUS} ${_err}) — telemetry is being DROPPED. The durable credential may have lapsed; re-provision emit via the tokenscope-setup MCP prompt or run /tokenscope:status." >&2
    write_sentinel "$TOK_STATUS" "oauth refresh failed: ${_err}"
    exit 1
  fi

  _new_access="$(json_str "$_tok_body" access_token)"
  _new_expires_in="$(json_num "$_tok_body" expires_in)"
  [ -z "$_new_expires_in" ] && _new_expires_in=0
  if [ -z "$_new_access" ]; then
    echo "TokenScope: emission auth FAILED (OAuth refresh returned no access_token) — telemetry is being DROPPED. Run /tokenscope:status." >&2
    write_sentinel "$TOK_STATUS" "oauth refresh returned no access_token"
    exit 1
  fi

  _new_exp_at="$((_now + _new_expires_in))"
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  _umask="$(umask)"
  umask 077
  _tmp_cache="$(mktemp "${ACCESS_CACHE}.tmp.XXXXXX" 2>/dev/null)" || _tmp_cache=""
  if [ -z "$_tmp_cache" ]; then
    umask "$_umask"
    echo "TokenScope: emission auth FAILED (cannot create a temp file under ${STATE_DIR}; mktemp unavailable or directory unwritable) — telemetry is being DROPPED." >&2
    write_sentinel 0 "cannot create access cache temp"
    exit 1
  fi
  _cache_bear="$(printf '%s' "$TOKENSCOPE_BEARER_ENDPOINT" | tr -d '\000-\037"\\')"
  [ "$_cache_bear" = "$TOKENSCOPE_BEARER_ENDPOINT" ] || _cache_bear=""
  if [ -n "$_tmp_cache" ]; then
    if printf '{"access_token":"%s","expires_at":%s,"bearer_endpoint":"%s"}\n' "$_new_access" "$_new_exp_at" "$_cache_bear" >"$_tmp_cache" 2>/dev/null; then
      mv -f "$_tmp_cache" "$ACCESS_CACHE" 2>/dev/null || rm -f "$_tmp_cache" 2>/dev/null
    else
      rm -f "$_tmp_cache" 2>/dev/null
    fi
  fi
  umask "$_umask"
  AUTH_TOKEN="$_new_access"
}


detect_plugin_version() {
  _pv_dir="$(dirname "$0" 2>/dev/null || echo .)"
  for _pv_file in "${_pv_dir}/../.claude-plugin/plugin.json" "${_pv_dir}/../plugin.json"; do
    if [ -f "$_pv_file" ]; then
      _pv_body="$(cat "$_pv_file" 2>/dev/null || echo '')"
      PLUGIN_VERSION="$(json_str "$_pv_body" version)"
      [ -n "$PLUGIN_VERSION" ] && return 0
    fi
  done
  return 0
}

detect_cli_version() {
  CLI_VERSION="$(printf '%s' "${CLAUDE_CODE_EXECPATH:-}" | tr '\\' '/' | sed -n 's|.*versions/\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*|\1|p')"
  if [ -z "$CLI_VERSION" ]; then
    CLI_VERSION="$(printf '%s' "${AI_AGENT:-}" | sed -n 's|.*claude-code_\([0-9][0-9]*\)-\([0-9][0-9]*\)-\([0-9][0-9]*\).*|\1.\2.\3|p')"
  fi
}

safe_version() {
  printf '%s' "$1" | tr -d '\000-\037' | sed -n 's|^\([A-Za-z0-9][A-Za-z0-9._+-]\{0,39\}\)$|\1|p'
}

detect_client_platform() {
  CLIENT_PLATFORM=""
  case "$(uname -s 2>/dev/null)" in
    Darwin) _cp_os=darwin ;;
    Linux) _cp_os=linux ;;
    MINGW*|MSYS*|CYGWIN*) _cp_os=win32 ;;
    *) return 0 ;;
  esac
  case "$(uname -m 2>/dev/null)" in
    x86_64|amd64) _cp_arch=x64 ;;
    aarch64|arm64) _cp_arch=arm64 ;;
    *) return 0 ;;
  esac
  CLIENT_PLATFORM="${_cp_os}-${_cp_arch}"
}

detect_client_surface() {
  CLIENT_SURFACE=""
  if [ "$TOOL" = "copilot-cli" ]; then
    case "${AI_AGENT:-}" in
      github_copilot_app_agent) CLIENT_SURFACE=app ;;
      github_copilot*) CLIENT_SURFACE=cli ;;
    esac
  else
    CLIENT_SURFACE="${CLAUDE_CODE_ENTRYPOINT:-}"
  fi
}

PLUGIN_VERSION=""
CLI_VERSION=""
detect_plugin_version
detect_cli_version
detect_client_platform
detect_client_surface
PLUGIN_VERSION="$(safe_version "$PLUGIN_VERSION")"
CLI_VERSION="$(safe_version "$CLI_VERSION")"
CLIENT_PLATFORM="$(safe_version "$CLIENT_PLATFORM")"
CLIENT_SURFACE="$(safe_version "$CLIENT_SURFACE")"

VERSION_HEADER_ARGS=""
if [ -n "$PLUGIN_VERSION" ]; then
  VERSION_HEADER_ARGS="-H X-TokenScope-Plugin-Version:${PLUGIN_VERSION}"
fi
if [ -n "$CLI_VERSION" ]; then
  VERSION_HEADER_ARGS="${VERSION_HEADER_ARGS} -H X-TokenScope-Client-Version:${CLI_VERSION}"
fi
if [ -n "$CLIENT_PLATFORM" ]; then
  VERSION_HEADER_ARGS="${VERSION_HEADER_ARGS} -H X-TokenScope-Client-Platform:${CLIENT_PLATFORM}"
fi
if [ -n "$CLIENT_SURFACE" ]; then
  VERSION_HEADER_ARGS="${VERSION_HEADER_ARGS} -H X-TokenScope-Client-Surface:${CLIENT_SURFACE}"
fi

present_bearer() {
  HTTP_STATUS=000
  BODY=""
  BEARER_EXPIRES_AT=""
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  _hdr="$(mktemp "${STATE_DIR}/.bearer-hdr.XXXXXX" 2>/dev/null)" || _hdr=""
  _resp="$(
    # shellcheck disable=SC2086 -- word-splitting $VERSION_HEADER_ARGS is intended;
    # its tokens are charset-constrained by safe_version above.
    printf 'Authorization: Bearer %s\n' "$AUTH_TOKEN" | curl -q -s --connect-timeout 5 --max-time 10 -w '\n%{http_code}' \
      --proto "$(proto_for "$TOKENSCOPE_BEARER_ENDPOINT")" \
      -H @- \
      $VERSION_HEADER_ARGS \
      ${_hdr:+-D "$_hdr"} \
      --url "${TOKENSCOPE_BEARER_ENDPOINT}" 2>/dev/null
  )" || _resp=""
  if [ -n "$_resp" ]; then
    HTTP_STATUS="$(printf '%s' "$_resp" | tail -n1)"
    BODY="$(printf '%s' "$_resp" | sed '$d')"
  fi
  if [ -n "$_hdr" ]; then
    BEARER_EXPIRES_AT="$(tr -d '\r' <"$_hdr" 2>/dev/null | tr 'A-Z' 'a-z' \
      | sed -n 's/^x-tokenscope-bearer-expires-at:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | tail -n1)"
    rm -f "$_hdr" 2>/dev/null
  fi
}

if [ -z "${TOKENSCOPE_BEARER_ENDPOINT:-}" ]; then
  echo "TokenScope: emission auth NOT CONFIGURED — TOKENSCOPE_BEARER_ENDPOINT not set (connect + provision emit via the tokenscope-setup MCP prompt first). Telemetry will not emit." >&2
  clear_degraded
  write_sentinel 0 "TOKENSCOPE_BEARER_ENDPOINT not set"
  exit 1
fi
assert_safe_endpoint "$TOKENSCOPE_BEARER_ENDPOINT" "TOKENSCOPE_BEARER_ENDPOINT"

_bindable="$(printf '%s' "$TOKENSCOPE_BEARER_ENDPOINT" | tr -d '\000-\037"\\')"
if [ "$_bindable" != "$TOKENSCOPE_BEARER_ENDPOINT" ]; then
  echo "TokenScope: emission auth FAILED (TOKENSCOPE_BEARER_ENDPOINT contains a quote, backslash or control character) — telemetry is being DROPPED. Re-run the tokenscope-setup MCP prompt." >&2
  write_sentinel 0 "bearer endpoint not bindable"
  exit 1
fi

if [ -z "${TOKENSCOPE_OAUTH_REFRESH_TOKEN:-}" ] \
  || [ -z "${TOKENSCOPE_OAUTH_TOKEN_ENDPOINT:-}" ] \
  || [ -z "${TOKENSCOPE_OAUTH_CLIENT_ID:-}" ]; then
  echo "TokenScope: emission auth NOT CONFIGURED — no OAuth credential (TOKENSCOPE_OAUTH_REFRESH_TOKEN/_TOKEN_ENDPOINT/_CLIENT_ID, and none found in ${STORE}); run the tokenscope-setup MCP prompt. Telemetry will not emit." >&2
  clear_degraded
  write_sentinel 0 "no OAuth credential configured"
  exit 1
fi
assert_safe_endpoint "$TOKENSCOPE_OAUTH_TOKEN_ENDPOINT" "TOKENSCOPE_OAUTH_TOKEN_ENDPOINT"

AUTH_TOKEN=""
USED_CACHE=0
VERDICT_SEEN=0

CACHED_TOKEN=""
CACHED_EXP=0
if [ -f "$ACCESS_CACHE" ]; then
  _cache="$(cat "$ACCESS_CACHE" 2>/dev/null || echo '')"
  CACHED_TOKEN="$(json_str "$_cache" access_token)"
  CACHED_EXP="$(json_num "$_cache" expires_at)"
  [ -z "$CACHED_EXP" ] && CACHED_EXP=0
  _cache_bear_now="$(printf '%s' "$TOKENSCOPE_BEARER_ENDPOINT" | tr -d '\000-\037"\\')"
  if [ "$_cache_bear_now" != "$TOKENSCOPE_BEARER_ENDPOINT" ] \
    || [ -z "$_cache_bear_now" ] \
    || [ "$(json_str "$_cache" bearer_endpoint)" != "$_cache_bear_now" ]; then
    CACHED_TOKEN=""
  fi
fi

NOW="$(now_epoch)"
if [ -n "$CACHED_TOKEN" ] && [ "$CACHED_EXP" -gt "$((NOW + EXPIRY_SKEW))" ] 2>/dev/null; then
  AUTH_TOKEN="$CACHED_TOKEN"
  USED_CACHE=1
else
  oauth_refresh # sets AUTH_TOKEN, or exits 1 on a failed refresh
fi

present_bearer

if [ "$USED_CACHE" = 1 ] && { [ "$HTTP_STATUS" = "401" ] || [ "$HTTP_STATUS" = "403" ]; }; then
  rm -f "$ACCESS_CACHE" 2>/dev/null
  VERDICT_SEEN=1
  drop_azure_cache
  oauth_refresh # forces a fresh token (or exits 1 if the credential is truly dead)
  present_bearer
fi

case "$HTTP_STATUS" in
  200)
    write_azure_cache "$BODY" "$BEARER_EXPIRES_AT"
    clear_degraded
    clear_sentinel
    printf '%s\n' "$BODY"
    exit 0
    ;;
  401 | 403)
    rm -f "$ACCESS_CACHE" 2>/dev/null
    drop_azure_cache
    clear_degraded
    SERVER_MSG="$(json_str "$BODY" statusMessage)"
    [ -z "$SERVER_MSG" ] && SERVER_MSG="$(json_str "$BODY" detail)"
    [ -z "$SERVER_MSG" ] && SERVER_MSG="Session expired or revoked"
    echo "TokenScope: emission auth FAILED (HTTP ${HTTP_STATUS} ${SERVER_MSG}) — telemetry is being DROPPED. Run /tokenscope:status or re-provision emit via the tokenscope-setup MCP prompt." >&2
    write_sentinel "$HTTP_STATUS" "$SERVER_MSG"
    exit 1
    ;;
  000)
    try_cached_bearer "could not reach ${TOKENSCOPE_BEARER_ENDPOINT}" || true
    echo "TokenScope: emission auth FAILED (could not reach ${TOKENSCOPE_BEARER_ENDPOINT}) — telemetry may be DROPPED. Check connectivity; run /tokenscope:status." >&2
    write_sentinel 0 "network error reaching bearer endpoint"
    exit 1
    ;;
  408 | 429 | 5*)
    try_cached_bearer "bearer endpoint HTTP ${HTTP_STATUS}" || true
    echo "TokenScope: emission auth FAILED (HTTP ${HTTP_STATUS}) — telemetry may be DROPPED. Run /tokenscope:status." >&2
    write_sentinel "$HTTP_STATUS" "bearer endpoint returned HTTP ${HTTP_STATUS}"
    exit 1
    ;;
  *)
    # Any other 4xx (404/410: the instance is gone; 400: misconfigured) is a
    # verdict, not weather — the cached bearer must not outlive it.
    drop_azure_cache
    clear_degraded
    echo "TokenScope: emission auth FAILED (HTTP ${HTTP_STATUS}) — telemetry may be DROPPED. Run /tokenscope:status or re-provision emit via the tokenscope-setup MCP prompt." >&2
    write_sentinel "$HTTP_STATUS" "bearer endpoint returned HTTP ${HTTP_STATUS}"
    exit 1
    ;;
esac
