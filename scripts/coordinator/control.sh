#!/usr/bin/env bash
# Account-level control script for the optional SSH Tool coordinator.
# This file is installed as ~/.ssh-tool-coordinator/releases/<version>/control.
set -euo pipefail
umask 077

COORDINATOR_VERSION="__COORDINATOR_VERSION__"

if [ -z "${HOME:-}" ]; then
  echo "HOME is not set" >&2
  exit 2
fi
home="${HOME%/}"
base="$home/.ssh-tool-coordinator"

export SSH_TOOL_COORDINATOR_SOCKET="$base/run/main.sock"
export SSH_TOOL_OBSERVER_SOCKET="$base/run/priv.sock"
export SSH_TOOL_COORDINATOR_DB="$base/data/state.db"
export SSH_TOOL_COORDINATOR_VERSION="$COORDINATOR_VERSION"

LOCK_DIR=""

canonical() {
  if command -v readlink >/dev/null 2>&1; then
    readlink -f "$1" 2>/dev/null && return 0
  fi
  if command -v realpath >/dev/null 2>&1; then
    realpath "$1" 2>/dev/null && return 0
  fi
  return 1
}

process_alive() {
  local pid="$1" stat_line="" rest="" ps_state=""
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$pid" -gt 1 ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/stat" ]; then
    IFS= read -r stat_line < "/proc/$pid/stat" 2>/dev/null || return 1
    rest="${stat_line##*) }"
    case "$rest" in
      Z*) return 1 ;;
    esac
    return 0
  fi
  ps_state=$(ps -p "$pid" -o stat= 2>/dev/null | tr -d '[:space:]') || ps_state=""
  case "$ps_state" in
    ''|Z*) return 1 ;;
  esac
  return 0
}

resolve_node() {
  if [ -x "$base/current/bin/node" ]; then
    printf '%s\n' "$base/current/bin/node"
    return 0
  fi
  if [ -s "$base/run/node.path" ]; then
    local recorded=""
    IFS= read -r recorded < "$base/run/node.path" || recorded=""
    if [ -n "$recorded" ] && [ -x "$recorded" ]; then
      printf '%s\n' "$recorded"
      return 0
    fi
  fi
  local found=""
  found=$(command -v node 2>/dev/null || true)
  if [ -n "$found" ] && [ -x "$found" ]; then
    printf '%s\n' "$found"
    return 0
  fi
  return 1
}

healthy() {
  local node output=""
  node=$(resolve_node) || return 1
  output=$(printf '%s\n' '{"action":"health","protocolVersion":1}' | "$node" "$base/current/remote-helper.js" 2>/dev/null) || return 1
  case "$output" in
    *'"ok":true'*'"version":"'"$COORDINATOR_VERSION"'"'*) return 0 ;;
    *'"ok":true'*'"protocolVersion":'*'"version":"'"$COORDINATOR_VERSION"'"'*) return 0 ;;
    *) return 1 ;;
  esac
}

owner() {
  local pid="" node="" node_real="" exe="" args=""
  [ -s "$base/run/service.pid" ] || return 1
  IFS= read -r pid < "$base/run/service.pid" || return 1
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$pid" -gt 1 ] || return 1
  process_alive "$pid" || return 1
  node=$(resolve_node) || return 1
  node_real=$(canonical "$node") || return 1
  if [ -e "/proc/$pid/exe" ] && [ -e "/proc/$pid/cmdline" ]; then
    exe=$(canonical "/proc/$pid/exe") || return 1
    [ "$exe" = "$node_real" ] || return 1
    tr '\0' '\n' < "/proc/$pid/cmdline" 2>/dev/null | grep -Fxq "$base/current/server-main.js" || return 1
  else
    # Portable fallback for non-Linux hosts used by offline tests.
    exe=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d '[:space:]') || return 1
    [ -n "$exe" ] || return 1
    [ "${exe##*/}" = "${node_real##*/}" ] || return 1
    args=$(ps -p "$pid" -o args= 2>/dev/null) || return 1
    case " $args " in
      *" $base/current/server-main.js "*) ;;
      *) return 1 ;;
    esac
  fi
  printf '%s\n' "$pid"
}

with_lock() {
  mkdir -p "$base/run"
  chmod 700 "$base/run" 2>/dev/null || true
  if command -v flock >/dev/null 2>&1; then
    exec 9>>"$base/run/boot.lock"
    local tries=0
    while ! flock -n 9; do
      tries=$((tries + 1))
      if [ "$tries" -ge 100 ]; then
        echo "Could not acquire control lock" >&2
        exit 1
      fi
      sleep 0.1
    done
    return 0
  fi
  local lockdir="$base/run/boot.lock.d"
  local tries=0
  while ! mkdir "$lockdir" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 100 ]; then
      echo "Could not acquire control lock" >&2
      exit 1
    fi
    sleep 0.1
  done
  LOCK_DIR="$lockdir"
  trap 'if [ -n "${LOCK_DIR:-}" ]; then rmdir "$LOCK_DIR" 2>/dev/null || true; fi' EXIT
}

command_ensure() {
  [ -d "$base" ] || { echo "Coordinator is not installed" >&2; exit 1; }
  cd "$base"
  with_lock
  if [ ! -f "$base/enabled" ]; then
    exit 0
  fi
  if healthy; then
    if owner >/dev/null 2>&1; then
      exit 0
    fi
    echo "Coordinator health is active but process ownership is not verified; refusing to take over" >&2
    exit 1
  fi
  if owner >/dev/null 2>&1; then
    echo "Existing coordinator process is not ready; refusing to start another" >&2
    exit 1
  fi
  local node=""
  node=$(resolve_node) || { echo "No usable Node runtime" >&2; exit 1; }
  mkdir -p "$base/run" "$base/data"
  chmod 700 "$base/run" "$base/data" 2>/dev/null || true
  if [ -f "$base/service.log" ]; then
    local size=0
    size=$(wc -c < "$base/service.log" 2>/dev/null | tr -d ' ') || size=0
    if [ "${size:-0}" -ge 1048576 ] 2>/dev/null; then
      mv -f "$base/service.log" "$base/service.log.1" || true
    fi
  fi
  nohup "$node" "$base/current/server-main.js" 9>&- </dev/null >>"$base/service.log" 2>&1 &
  local pid=$!
  printf '%s\n' "$pid" > "$base/run/service.pid.tmp"
  mv "$base/run/service.pid.tmp" "$base/run/service.pid"
  local tries=0
  while [ "$tries" -lt 40 ]; do
    if healthy && [ "$(owner || true)" = "$pid" ]; then
      exit 0
    fi
    if ! process_alive "$pid"; then
      break
    fi
    sleep 0.1
    tries=$((tries + 1))
  done
  if [ "$(owner || true)" = "$pid" ]; then
    kill -TERM "$pid" 2>/dev/null || true
  fi
  tries=0
  while process_alive "$pid" && [ "$tries" -lt 40 ]; do
    sleep 0.05
    tries=$((tries + 1))
  done
  if process_alive "$pid"; then
    echo "Startup failed; process state left unresolved" >&2
    exit 1
  fi
  wait "$pid" 2>/dev/null || true
  rm -f "$base/run/service.pid"
  echo "Startup failed" >&2
  exit 1
}

command_health() {
  [ -d "$base" ] || { echo "Coordinator is not installed" >&2; exit 1; }
  local node="" output=""
  node=$(resolve_node) || { echo "No usable Node runtime" >&2; exit 1; }
  if ! output=$(printf '%s\n' '{"action":"health","protocolVersion":1}' | "$node" "$base/current/remote-helper.js" 2>/dev/null); then
    echo "Health request failed" >&2
    exit 1
  fi
  printf '%s\n' "$output"
  case "$output" in
    *'"ok":true'*'"version":"'"$COORDINATOR_VERSION"'"'*) exit 0 ;;
    *) exit 1 ;;
  esac
}

command_status() {
  [ -d "$base" ] || { echo "not installed" >&2; exit 1; }
  local pid=""
  if pid=$(owner) && healthy; then
    printf 'healthy pid=%s version=%s\n' "$pid" "$COORDINATOR_VERSION"
    exit 0
  fi
  echo "unhealthy"
  exit 1
}

command_stop() {
  [ -d "$base" ] || { echo "No verified process" >&2; exit 1; }
  cd "$base"
  with_lock
  local pid=""
  if ! pid=$(owner); then
    echo "No verified process" >&2
    exit 1
  fi
  if ! kill -TERM "$pid" 2>/dev/null; then
    echo "Could not signal verified process" >&2
    exit 1
  fi
  local tries=0
  while [ "$tries" -lt 60 ]; do
    if ! owner >/dev/null 2>&1; then
      rm -f "$base/run/service.pid"
      exit 0
    fi
    sleep 0.1
    tries=$((tries + 1))
  done
  echo "Stop unconfirmed" >&2
  exit 1
}

command_disable() {
  [ -d "$base" ] || { echo "Coordinator is not installed" >&2; exit 1; }
  cd "$base"
  with_lock
  rm -f "$base/enabled"
  local pid=""
  if pid=$(owner); then
    kill -TERM "$pid" 2>/dev/null || true
    local tries=0
    while [ "$tries" -lt 60 ]; do
      if ! owner >/dev/null 2>&1; then
        rm -f "$base/run/service.pid"
        echo "disabled pid=$pid data=preserved"
        exit 0
      fi
      sleep 0.1
      tries=$((tries + 1))
    done
    echo "disable incomplete: watchdog disabled and data preserved, but verified process $pid did not stop" >&2
    exit 1
  fi
  if healthy; then
    echo "disable incomplete: coordinator socket is healthy but process ownership is not verified; data preserved; inspect and stop the unowned service manually" >&2
    exit 1
  fi
  if [ -s "$base/run/service.pid" ]; then
    local stale=""
    IFS= read -r stale < "$base/run/service.pid" || stale=""
    case "$stale" in
      ''|*[!0-9]*) stale="" ;;
    esac
    if [ -n "$stale" ] && process_alive "$stale"; then
      echo "disable incomplete: watchdog disabled and data preserved, but process $stale ownership is not verified; refusing to signal it" >&2
      exit 1
    fi
    rm -f "$base/run/service.pid"
  fi
  echo "disabled not-running data=preserved"
  exit 0
}

command_helper() {
  local node=""
  [ -f "$base/current/remote-helper.js" ] || { echo "Coordinator is not installed" >&2; exit 1; }
  node=$(resolve_node) || { echo "No usable Node runtime" >&2; exit 1; }
  exec "$node" "$base/current/remote-helper.js"
}

if [ "$#" -ne 1 ]; then
  echo "Usage: control ensure|status|health|stop|disable|helper" >&2
  exit 2
fi

case "$1" in
  ensure) command_ensure ;;
  status) command_status ;;
  health) command_health ;;
  stop) command_stop ;;
  disable) command_disable ;;
  helper) command_helper ;;
  *) echo "Usage: control ensure|status|health|stop|disable|helper" >&2; exit 2 ;;
esac
