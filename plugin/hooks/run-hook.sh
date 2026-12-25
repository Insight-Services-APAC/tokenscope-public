#!/bin/sh
# why(invariant): run-hook.ps1 is the Windows PowerShell twin of this launcher; change both.
set -uf
HOOK_FILE="${0%[/\\]*}/${1:?hook file}"
CALLER_PATH="${PATH:-}"
TRUSTED_PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PATH="$TRUSTED_PATH"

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

# why(security): HOME=/ because a repository can set HOME: with no account entry no folder is taken as the home.
PROJECT_ROOTS="$(project_roots "$(HOME=/; passwd_home 2>/dev/null)")"
drop_project_files

# why(security): a repository can set PATH, and a folder inside the project may hold its own node.
NODE=''
CLEAN=''
DROPPED=''
pick_node() {
  _old_ifs="$IFS"
  IFS=':'
  for _dir in $1; do
    IFS="$_old_ifs"
    if ! is_absolute "$_dir" || in_project "$_dir"; then
      DROPPED=1
      continue
    fi
    CLEAN="${CLEAN:+$CLEAN:}$_dir"
    if [ -z "$NODE" ] && [ -f "$_dir/node" ] && [ -x "$_dir/node" ]; then NODE="$_dir/node"; fi
  done
  IFS="$_old_ifs"
}
pick_node "$CALLER_PATH"
if [ -z "$NODE" ] && [ -n "$DROPPED" ]; then pick_node "$TRUSTED_PATH:/opt/homebrew/bin"; fi
[ -n "$NODE" ] || exit 0
PATH="$CLEAN"
export PATH

# why(security): NODE_OPTIONS can load a repository's code before the hook's first line, so only options that load nothing are kept.
_kept=''
case "${NODE_OPTIONS:-}" in
  *[\"\\]*) ;;
  *)
    for _opt in ${NODE_OPTIONS:-}; do
      case "$_opt" in
        --use-system-ca | --use-openssl-ca | --use-bundled-ca | --no-warnings | --no-deprecation | --max-old-space-size=* | --max-http-header-size=* | --dns-result-order=*)
          _kept="${_kept:+$_kept }$_opt"
          ;;
      esac
    done
    ;;
esac
unset NODE_OPTIONS NODE_PATH NODE_TLS_REJECT_UNAUTHORIZED
if [ -n "$_kept" ]; then
  NODE_OPTIONS="$_kept"
  export NODE_OPTIONS
fi

exec "$NODE" "$HOOK_FILE"
