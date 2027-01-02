#!/usr/bin/env bash
# Read-only probe and transactional remote installer for the optional
# SSH Tool coordinator. deploy.py sends this script on standard input.
set -euo pipefail
umask 077

HELPER_CONTENT=__HELPER_CONTENT__
HELPER_NAME="ssh-tool-coordinator-helper"

if [ -z "${HOME:-}" ]; then
  printf 'ERROR: HOME is not set\n' >&2
  exit 2
fi
home="${HOME%/}"
root="$home/.ssh-tool-coordinator"

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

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

detect_sha_tool() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s\n' sha256sum
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s\n' shasum
  elif command -v openssl >/dev/null 2>&1; then
    printf '%s\n' openssl
  else
    printf '%s\n' none
  fi
}

file_sha256() {
  local tool="$1" file="$2"
  case "$tool" in
    sha256sum) sha256sum "$file" | awk '{print $1}' ;;
    shasum) shasum -a 256 "$file" | awk '{print $1}' ;;
    openssl) openssl dgst -sha256 "$file" | awk '{print $NF}' ;;
    *) return 1 ;;
  esac
}

emit() {
  printf '%s=%s\n' "$1" "$2"
}

validate_bin_dir() {
  # Match deploy.py's normalized HOME-relative directory components.
  [ "${#1}" -le 200 ] || die "INVALID_INPUT: invalid bin directory"
  case "/$1/" in
    *//*|*/./*|*/../*|*/-*|*[!A-Za-z0-9._@+/-]*) die "INVALID_INPUT: invalid bin directory" ;;
  esac
}

cmd_probe() {
  local version="${1:-}" bin_dir="${2:-}"
  validate_bin_dir "$bin_dir"
  local os arch uid home_real sha_tool crontab_available
  local bin_path bin_dir_exists=0 bin_dir_kind=none bin_dir_writable=0
  local bin_dir_inside_home=0 bin_parent_inside_home=0 bin_dir_real=""
  local home_writable=0 path_has_bin=0
  local node_path="" node_real="" node_ok=0 node_version=""
  local link_path link_kind=none link_raw="" link_resolved=""
  local found="" found_resolved=""
  local root_exists=0 root_kind=none root_owned=0 root_empty=0
  local top_conflict=0 releases_conflict=0 releases_kind=none
  local current_kind=none current_target="" current_resolved=""
  local release_kind=none release_owned=0 socket_exists=0 socket_conflict=0
  local pid_file_exists=0

  os=$(uname -s 2>/dev/null || true)
  arch=$(uname -m 2>/dev/null || true)
  uid=$(id -u 2>/dev/null || true)
  home_real=$(canonical "$home" 2>/dev/null || printf '%s' "$home")
  sha_tool=$(detect_sha_tool)
  crontab_available=0
  command -v crontab >/dev/null 2>&1 && crontab_available=1
  [ -w "$home" ] && home_writable=1

  bin_path="$home/$bin_dir"
  if [ -L "$bin_path" ] || [ -e "$bin_path" ]; then
    bin_dir_exists=1
    if [ -d "$bin_path" ]; then
      bin_dir_kind=dir
      bin_dir_real=$(canonical "$bin_path" 2>/dev/null || true)
      case "$bin_dir_real/" in
        "$home_real/"*) bin_dir_inside_home=1 ;;
      esac
      [ -w "$bin_path" ] && bin_dir_writable=1
    else
      bin_dir_kind=other
    fi
  fi
  if [ "$bin_dir_exists" = 0 ]; then
    local ancestor="$bin_path"
    while [ ! -e "$ancestor" ] && [ ! -L "$ancestor" ] && [ "$ancestor" != "/" ] && [ "$ancestor" != "." ]; do
      ancestor=$(dirname "$ancestor")
    done
    local ancestor_real=""
    ancestor_real=$(canonical "$ancestor" 2>/dev/null || printf '%s' "$ancestor")
    case "$ancestor_real/" in
      "$home_real/"*) bin_parent_inside_home=1 ;;
    esac
  fi

  local expected_bin="${bin_path%/}"
  local expected_real="$bin_dir_real"
  local entry entry_norm entry_real
  local IFS_SAVE="${IFS:-}"
  if [ -n "${PATH:-}" ]; then
    IFS=:
    for entry in $PATH; do
      IFS="$IFS_SAVE"
      [ -n "$entry" ] || continue
      case "$entry" in
        "~") entry="$home" ;;
        "~/"*) entry="$home/${entry#\~/}" ;;
      esac
      entry_norm="${entry%/}"
      [ -n "$entry_norm" ] || entry_norm="/"
      if [ "$entry_norm" = "$expected_bin" ]; then
        path_has_bin=1
        break
      fi
      if [ -n "$expected_real" ] && [ -d "$entry" ]; then
        entry_real=$(canonical "$entry" 2>/dev/null || true)
        if [ -n "$entry_real" ] && [ "$entry_real" = "$expected_real" ]; then
          path_has_bin=1
          break
        fi
      fi
    done
    IFS="$IFS_SAVE"
  fi

  if command -v node >/dev/null 2>&1; then
    node_path=$(command -v node)
    if [ -n "$node_path" ] && [ -x "$node_path" ]; then
      node_real=$(canonical "$node_path" 2>/dev/null || printf '%s' "$node_path")
      node_version=$("$node_path" --version 2>/dev/null || true)
      if "$node_path" -e "import('node:sqlite').then(m=>{if(typeof m.DatabaseSync!=='function')process.exit(1)}).catch(()=>process.exit(1))" >/dev/null 2>&1; then
        node_ok=1
      fi
    fi
  fi

  link_path="$bin_path/$HELPER_NAME"
  if [ -L "$link_path" ]; then
    link_kind=symlink
    link_raw=$(readlink "$link_path" 2>/dev/null || true)
    link_resolved=$(canonical "$link_path" 2>/dev/null || true)
  elif [ -e "$link_path" ]; then
    link_kind=file
  fi
  found=$(command -v "$HELPER_NAME" 2>/dev/null || true)
  if [ -n "$found" ]; then
    case "$found" in
      /*) found_resolved=$(canonical "$found" 2>/dev/null || true) ;;
      *) found_resolved="" ;;
    esac
  fi

  if [ -L "$root" ]; then
    root_exists=1; root_kind=symlink
  elif [ -d "$root" ]; then
    root_exists=1; root_kind=dir
  elif [ -e "$root" ]; then
    root_exists=1; root_kind=other
  fi

  if [ "$root_kind" = dir ]; then
    if [ -O "$root" ]; then root_owned=1; fi
    root_empty=1
    local entry base
    for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      root_empty=0
      base=${entry##*/}
      case "$base" in
        releases|current|enabled|data|run|service.log|service.log.1|install.lock) ;;
        *) top_conflict=1 ;;
      esac
    done
    if [ -L "$root/releases" ]; then
      releases_kind=symlink; releases_conflict=1
    elif [ -d "$root/releases" ]; then
      releases_kind=dir
      for entry in "$root/releases"/* "$root/releases"/.[!.]* "$root/releases"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        base=${entry##*/}
        if [ "$base" != "$version" ]; then
          releases_conflict=1
        fi
      done
    elif [ -e "$root/releases" ]; then
      releases_kind=other; releases_conflict=1
    else
      releases_kind=none
    fi
    if [ -L "$root/current" ]; then
      current_kind=symlink
      current_target=$(readlink "$root/current" 2>/dev/null || true)
      current_resolved=$(canonical "$root/current" 2>/dev/null || true)
    elif [ -d "$root/current" ]; then
      current_kind=dir
    elif [ -e "$root/current" ]; then
      current_kind=other
    fi
    local release_path="$root/releases/$version"
    if [ -L "$release_path" ]; then
      release_kind=symlink
    elif [ -d "$release_path" ]; then
      release_kind=dir
      if [ -O "$release_path" ]; then release_owned=1; fi
    elif [ -e "$release_path" ]; then
      release_kind=other
    fi
    if [ -e "$root/run/main.sock" ] || [ -L "$root/run/main.sock" ]; then
      if [ -S "$root/run/main.sock" ]; then
        socket_exists=1
      else
        socket_conflict=1
      fi
    fi
    if [ -e "$root/run/service.pid" ] || [ -L "$root/run/service.pid" ]; then
      pid_file_exists=1
    fi
  fi

  emit os "$os"
  emit arch "$arch"
  emit uid "$uid"
  emit home "$home"
  emit home_real "$home_real"
  emit home_writable "$home_writable"
  emit sha_tool "$sha_tool"
  emit crontab_available "$crontab_available"
  emit bin_dir_exists "$bin_dir_exists"
  emit bin_dir_kind "$bin_dir_kind"
  emit bin_dir_writable "$bin_dir_writable"
  emit bin_dir_inside_home "$bin_dir_inside_home"
  emit bin_parent_inside_home "$bin_parent_inside_home"
  emit bin_dir_real "$bin_dir_real"
  emit path_has_bin "$path_has_bin"
  emit node_path "$node_path"
  emit node_real "$node_real"
  emit node_ok "$node_ok"
  emit node_version "$node_version"
  emit helper_link_kind "$link_kind"
  emit helper_link_raw "$link_raw"
  emit helper_link_resolved "$link_resolved"
  emit helper_found "$found"
  emit helper_found_resolved "$found_resolved"
  emit root_exists "$root_exists"
  emit root_kind "$root_kind"
  emit root_owned "$root_owned"
  emit root_empty "$root_empty"
  emit top_conflict "$top_conflict"
  emit releases_conflict "$releases_conflict"
  emit releases_kind "$releases_kind"
  emit current_kind "$current_kind"
  emit current_target "$current_target"
  emit current_resolved "$current_resolved"
  emit release_kind "$release_kind"
  emit release_owned "$release_owned"
  emit socket_exists "$socket_exists"
  emit socket_conflict "$socket_conflict"
  emit pid_file_exists "$pid_file_exists"
}

# Install-mode state.
nonce=""
staging=""
version=""
release_dir=""
current_path=""
bin_dir_path=""
link_path=""
root_preexisted=0
runtime_mode=""
node_path=""
node_path_backup=""
written_node_path=""
cron_flag=0
cron_changed=0
cron_prev_existed=0
cron_prev_file=""
cron_new_file=""
cron_err_file=""
cron_verify_file=""
was_running=0
ensure_attempted=0
mutation_started=0
rolled_back=0
rollback_warn=0
iso_dir=""
iso_pid=""
iso_sock=""
iso_obs=""
iso_db=""
iso_log=""
iso_node=""
iso_server_path=""
iso_unresolved=0
created_releases_dir=0
created_run=0
created_data=0
created_release=0
created_current=0
created_link=0
created_bin_dir=0
created_enabled=0
created_service_log=0
created_node_path=0
idempotent_mode=0
SHA_TOOL=""

release_install_lock() {
  if [ "${install_lock_held:-0}" = 1 ]; then
    install_lock_held=0
    if [ -d "$root" ]; then
      rm -f "$root/install.lock" 2>/dev/null || true
    fi
  fi
}

acquire_install_lock() {
  if ! (set -o noclobber; printf '%s\n' "$$" > "$root/install.lock") 2>/dev/null; then
    if [ -n "$staging" ] && { [ -e "$staging" ] || [ -L "$staging" ]; }; then
      rm -rf "$staging" 2>/dev/null || true
    fi
    die "INSTALL_BUSY: another installation is active"
  fi
  install_lock_held=1
  install_lock_mode=file
}

iso_process_owned() {
  [ -n "${iso_pid:-}" ] || return 1
  process_alive "$iso_pid" || return 1
  [ -n "${iso_node:-}" ] && [ -n "${iso_server_path:-}" ] || return 1
  local node_real="" exe="" args=""
  node_real=$(canonical "$iso_node" 2>/dev/null) || return 1
  [ -n "$node_real" ] || return 1
  if [ -e "/proc/$iso_pid/exe" ] && [ -e "/proc/$iso_pid/cmdline" ]; then
    exe=$(canonical "/proc/$iso_pid/exe" 2>/dev/null) || return 1
    [ "$exe" = "$node_real" ] || return 1
    tr '\0' '\n' < "/proc/$iso_pid/cmdline" 2>/dev/null | grep -Fxq "$iso_server_path" || return 1
    return 0
  fi
  exe=$(ps -p "$iso_pid" -o comm= 2>/dev/null | tr -d '[:space:]') || return 1
  [ -n "$exe" ] && [ "${exe##*/}" = "${node_real##*/}" ] || return 1
  args=$(ps -p "$iso_pid" -o args= 2>/dev/null) || return 1
  case " $args " in
    *" $iso_server_path "*) return 0 ;;
    *) return 1 ;;
  esac
}

cleanup_isolated() {
  local unresolved=0
  if [ -n "${iso_pid:-}" ] && process_alive "$iso_pid"; then
    if iso_process_owned; then
      kill -TERM "$iso_pid" 2>/dev/null || true
    else
      unresolved=1
    fi
    local tries=0
    while process_alive "$iso_pid" && [ "$tries" -lt 30 ]; do
      sleep 0.05
      tries=$((tries + 1))
    done
    if process_alive "$iso_pid"; then
      unresolved=1
    fi
  fi
  if [ -n "${iso_pid:-}" ] && ! process_alive "$iso_pid"; then
    wait "$iso_pid" 2>/dev/null || true
  fi
  if [ "$unresolved" = 1 ]; then
    iso_unresolved=1
    return 1
  fi
  iso_pid=""
  if [ -n "${iso_sock:-}" ]; then
    rm -f "$iso_sock" "$iso_sock.lock" "$iso_sock.lock.reclaim" 2>/dev/null || true
  fi
  if [ -n "${iso_obs:-}" ]; then
    rm -f "$iso_obs" "$iso_obs.lock" "$iso_obs.lock.reclaim" 2>/dev/null || true
  fi
  if [ -n "${iso_db:-}" ]; then
    rm -f "$iso_db" "$iso_db-wal" "$iso_db-shm" 2>/dev/null || true
  fi
  if [ -n "${iso_log:-}" ]; then
    rm -f "$iso_log" 2>/dev/null || true
  fi
  iso_sock=""
  iso_obs=""
  iso_db=""
  iso_log=""
  return 0
}

cleanup_temp_files() {
  if [ -n "$root" ] && [ -d "$root" ]; then
    rm -f "$root/.current-$nonce" "$root/run/.node.path.tmp.$nonce" 2>/dev/null || true
    rm -f "$root/run/.cron-prev.$nonce" "$root/run/.cron-new.$nonce" "$root/run/.cron-err.$nonce" "$root/run/.cron-verify.$nonce" "$root/run/.cron-current.$nonce" "$root/run/.cron-after.$nonce" 2>/dev/null || true
  fi
  if [ -n "${link_path:-}" ]; then
    rm -f "$link_path.tmp.$nonce" 2>/dev/null || true
  fi
  if [ "${rolled_back:-0}" = 0 ] && [ -n "${node_path_backup:-}" ] && [ -f "$node_path_backup" ]; then
    rm -f "$node_path_backup" 2>/dev/null || true
  fi
}

restore_crontab() {
  local current_file="$root/run/.cron-current.$nonce"
  if [ -z "${cron_new_file:-}" ]; then
    cron_changed=0
    return 0
  fi
  if ! crontab -l >"$current_file" 2>/dev/null; then
    rollback_warn=1
    cron_changed=0
    return 1
  fi
  if ! cmp -s "$current_file" "$cron_new_file"; then
    if [ "${cron_prev_existed:-0}" = 1 ] && [ -f "${cron_prev_file:-}" ] && cmp -s "$current_file" "$cron_prev_file"; then
      cron_changed=0
      return 0
    fi
    if [ "${cron_prev_existed:-0}" = 0 ] && [ ! -s "$current_file" ]; then
      cron_changed=0
      return 0
    fi
    rollback_warn=1
    cron_changed=0
    return 1
  fi
  if [ "${cron_prev_existed:-0}" = 1 ] && [ -f "${cron_prev_file:-}" ]; then
    if ! crontab "$cron_prev_file" >/dev/null 2>&1; then
      rollback_warn=1
      cron_changed=0
      return 1
    fi
  else
    if ! printf '' | crontab - >/dev/null 2>&1; then
      rollback_warn=1
      cron_changed=0
      return 1
    fi
  fi
  cron_changed=0
  return 0
}

release_is_expected() {
  local dir="$1" i name sha path actual entry base sub subbase
  for i in "${!EXPECTED_NAMES[@]}"; do
    name="${EXPECTED_NAMES[$i]}"
    sha="${EXPECTED_SHAS[$i]}"
    path="$dir/$name"
    [ -f "$path" ] && [ ! -L "$path" ] || return 1
    actual=$(file_sha256 "$SHA_TOOL" "$path" 2>/dev/null || true)
    [ "$actual" = "$sha" ] || return 1
  done
  path="$dir/$HELPER_NAME"
  [ -f "$path" ] && [ ! -L "$path" ] || return 1
  actual=$(file_sha256 "$SHA_TOOL" "$path" 2>/dev/null || true)
  [ "$actual" = "$HELPER_SHA" ] || return 1
  for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base=${entry##*/}
    if [ "$base" = "$HELPER_NAME" ]; then
      continue
    fi
    manifest_top_allowed "$base" || return 1
    if [ -d "$entry" ] && [ ! -L "$entry" ]; then
      for sub in "$entry"/* "$entry"/.[!.]* "$entry"/..?*; do
        [ -e "$sub" ] || [ -L "$sub" ] || continue
        subbase=${sub##*/}
        manifest_has_name "$base/$subbase" || return 1
        [ -f "$sub" ] && [ ! -L "$sub" ] || return 1
      done
    fi
  done
  return 0
}

rollback() {
  rolled_back=1
  set +e
  local preserve_all=0 release_preserved=0
  if ! cleanup_isolated; then
    rollback_warn=1
    preserve_all=1
  fi
  if [ "${cron_changed:-0}" = 1 ]; then
    restore_crontab
  fi
  if [ "${ensure_attempted:-0}" = 1 ] && [ "${was_running:-0}" = 0 ] && [ -n "${root:-}" ] && [ -x "$root/current/control" ]; then
    if ! "$root/current/control" stop >/dev/null 2>&1; then
      if [ -f "$root/run/service.pid" ]; then
        rollback_warn=1
        preserve_all=1
      fi
    fi
  fi
  if [ "$preserve_all" = 0 ]; then
    if [ "${created_link:-0}" = 1 ] && [ -n "${link_path:-}" ] && [ -L "$link_path" ]; then
      local expected_link="" actual_link=""
      expected_link=$(canonical "$root/current/$HELPER_NAME" 2>/dev/null || true)
      actual_link=$(canonical "$link_path" 2>/dev/null || true)
      if [ -n "$expected_link" ] && [ "$actual_link" = "$expected_link" ]; then
        rm -f "$link_path" 2>/dev/null || rollback_warn=1
      else
        rollback_warn=1
      fi
    fi
    if [ "${created_bin_dir:-0}" = 1 ] && [ -n "${bin_dir_path:-}" ] && [ -d "$bin_dir_path" ] && [ ! -L "$bin_dir_path" ]; then
      local d="$bin_dir_path"
      while [ -n "$d" ] && [ "$d" != "$home" ] && [ "$d" != "/" ] && [ "$d" != "." ]; do
        rmdir "$d" 2>/dev/null || break
        d=$(dirname "$d")
      done
      if [ -d "$bin_dir_path" ]; then
        rollback_warn=1
      fi
    fi
    if [ "${created_enabled:-0}" = 1 ] && [ -e "$root/enabled" ]; then
      if [ -f "$root/enabled" ] && [ ! -L "$root/enabled" ] && [ ! -s "$root/enabled" ]; then
        rm -f "$root/enabled" 2>/dev/null || rollback_warn=1
      else
        rollback_warn=1
      fi
    fi
    if [ "${created_node_path:-0}" = 1 ] && [ -f "$root/run/node.path" ]; then
      local current_node=""
      current_node=$(head -n 1 "$root/run/node.path" 2>/dev/null || true)
      if [ "$current_node" = "${written_node_path:-}" ]; then
        rm -f "$root/run/node.path" 2>/dev/null || rollback_warn=1
      else
        rollback_warn=1
      fi
    elif [ -n "${node_path_backup:-}" ] && [ -f "$node_path_backup" ] && [ -f "$root/run/node.path" ]; then
      local current_node=""
      current_node=$(head -n 1 "$root/run/node.path" 2>/dev/null || true)
      if [ "$current_node" = "${written_node_path:-}" ]; then
        mv -f "$node_path_backup" "$root/run/node.path" 2>/dev/null || rollback_warn=1
      else
        rollback_warn=1
      fi
    fi
    if [ "${created_release:-0}" = 1 ] && [ -n "${release_dir:-}" ] && [ -d "$release_dir" ]; then
      if release_is_expected "$release_dir"; then
        rm -rf "$release_dir" 2>/dev/null || rollback_warn=1
      else
        rollback_warn=1
        release_preserved=1
      fi
    fi
    if [ "${created_current:-0}" = 1 ] && [ -L "$root/current" ] && [ "$release_preserved" = 0 ]; then
      local current_target=""
      current_target=$(readlink "$root/current" 2>/dev/null || true)
      if [ "$current_target" = "releases/$version" ]; then
        rm -f "$root/current" 2>/dev/null || rollback_warn=1
      else
        rollback_warn=1
      fi
    fi
    if [ "${created_releases_dir:-0}" = 1 ] && [ -d "$root/releases" ]; then
      rmdir "$root/releases" 2>/dev/null || rollback_warn=1
    fi
    if [ -n "${staging:-}" ] && { [ -e "$staging" ] || [ -L "$staging" ]; }; then
      rm -rf "$staging" 2>/dev/null || rollback_warn=1
    fi
    if [ "${created_run:-0}" = 1 ] && [ -d "$root/run" ]; then
      rm -f "$root/run"/main.sock "$root/run"/main.sock.lock "$root/run"/main.sock.lock.reclaim \
            "$root/run"/priv.sock "$root/run"/priv.sock.lock "$root/run"/priv.sock.lock.reclaim \
            "$root/run"/service.pid "$root/run"/service.pid.tmp "$root/run"/boot.lock \
            "$root/run"/boot.lock.d "$root/run"/node.path "$root/run"/.node.path.prev."$nonce" \
            "$root/run"/.cron-prev."$nonce" "$root/run"/.cron-new."$nonce" \
            "$root/run"/.cron-err."$nonce" "$root/run"/.cron-current."$nonce" \
            "$root/run"/.cron-after."$nonce" "$root/run"/.cron-verify."$nonce" 2>/dev/null || true
      if ! rmdir "$root/run" 2>/dev/null; then
        rollback_warn=1
      fi
    fi
    if [ "${created_data:-0}" = 1 ] && [ -d "$root/data" ]; then
      rm -f "$root/data/state.db" "$root/data/state.db-wal" "$root/data/state.db-shm" 2>/dev/null || true
      if ! rmdir "$root/data" 2>/dev/null; then
        rollback_warn=1
      fi
    fi
    if [ "${created_service_log:-0}" = 1 ]; then
      rm -f "$root/service.log" 2>/dev/null || true
    fi
  fi
  if [ "$preserve_all" = 0 ] && [ -n "$root" ] && [ -d "$root" ]; then
    rm -f "$root/run/.cron-prev.$nonce" "$root/run/.cron-new.$nonce" "$root/run/.cron-err.$nonce" \
          "$root/run/.cron-verify.$nonce" "$root/run/.cron-current.$nonce" "$root/run/.cron-after.$nonce" 2>/dev/null || true
  fi
  release_install_lock
  if [ "$preserve_all" = 0 ] && [ "${root_preexisted:-0}" = 0 ] && [ -d "$root" ]; then
    rmdir "$root" 2>/dev/null || true
    if [ -d "$root" ]; then
      rollback_warn=1
    fi
  fi
  set -e
}

on_exit() {
  local status=$?
  trap - EXIT
  set +e
  if ! cleanup_isolated; then
    rollback_warn=1
  fi
  if [ "$status" -ne 0 ] && [ "${rolled_back:-0}" = 0 ]; then
    if [ "${mutation_started:-0}" = 1 ]; then
      rollback
    fi
    if [ "${rollback_warn:-0}" = 0 ]; then
      printf 'ROLLBACK=complete\n' >&2
    else
      printf 'ROLLBACK=partial\n' >&2
    fi
  fi
  cleanup_temp_files
  release_install_lock
  set -e
  exit "$status"
}

manifest_has_name() {
  local want="$1" i
  for i in "${!EXPECTED_NAMES[@]}"; do
    if [ "${EXPECTED_NAMES[$i]}" = "$want" ]; then
      return 0
    fi
  done
  return 1
}

manifest_top_allowed() {
  local top="$1" i
  for i in "${!EXPECTED_NAMES[@]}"; do
    local name="${EXPECTED_NAMES[$i]}"
    if [ "$name" = "$top" ]; then
      return 0
    fi
    case "$name" in
      "$top"/*) return 0 ;;
    esac
  done
  return 1
}

verify_dir() {
  local dir="$1" want_helper="$2"
  local i name sha path actual base entry sub subbase
  for i in "${!EXPECTED_NAMES[@]}"; do
    name="${EXPECTED_NAMES[$i]}"
    sha="${EXPECTED_SHAS[$i]}"
    path="$dir/$name"
    if [ ! -f "$path" ] || [ -L "$path" ]; then
      die "VERIFY_FAILED: staged file verification failed"
    fi
    actual=$(file_sha256 "$SHA_TOOL" "$path" 2>/dev/null || true)
    if [ "$actual" != "$sha" ]; then
      die "VERIFY_FAILED: remote SHA256 verification failed"
    fi
  done
  if [ "$want_helper" = 1 ]; then
    path="$dir/$HELPER_NAME"
    if [ ! -f "$path" ] || [ -L "$path" ]; then
      die "VERIFY_FAILED: staged helper verification failed"
    fi
    actual=$(file_sha256 "$SHA_TOOL" "$path" 2>/dev/null || true)
    if [ "$actual" != "$HELPER_SHA" ]; then
      die "VERIFY_FAILED: remote SHA256 verification failed"
    fi
  fi
  for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base=${entry##*/}
    if [ "$base" = "$HELPER_NAME" ] && [ "$want_helper" = 1 ]; then
      continue
    fi
    if ! manifest_top_allowed "$base"; then
      die "CONFLICT: release directory contains conflicting entries"
    fi
    if [ -d "$entry" ] && [ ! -L "$entry" ]; then
      for sub in "$entry"/* "$entry"/.[!.]* "$entry"/..?*; do
        [ -e "$sub" ] || [ -L "$sub" ] || continue
        subbase=${sub##*/}
        if ! manifest_has_name "$base/$subbase"; then
          die "CONFLICT: release directory contains conflicting entries"
        fi
        if [ ! -f "$sub" ] || [ -L "$sub" ]; then
          die "CONFLICT: release directory contains conflicting entries"
        fi
      done
    fi
  done
}

cron_apply() {
  command -v crontab >/dev/null 2>&1 || die "CRON_FAILED: crontab command not found"
  cron_prev_file="$root/run/.cron-prev.$nonce"
  cron_new_file="$root/run/.cron-new.$nonce"
  cron_err_file="$root/run/.cron-err.$nonce"
  cron_after_file="$root/run/.cron-after.$nonce"
  if crontab -l >"$cron_prev_file" 2>"$cron_err_file"; then
    cron_prev_existed=1
  elif [ ! -s "$cron_prev_file" ] && grep -qi 'no crontab' "$cron_err_file" 2>/dev/null; then
    : > "$cron_prev_file"
    cron_prev_existed=0
  else
    die "CRON_FAILED: unable to read crontab"
  fi
  if ! awk '
    BEGIN { state=0; bad=0 }
    $0 == "# ssh-tool-coordinator: begin" { if (state==1) { bad=1; exit 2 } state=1; next }
    $0 == "# ssh-tool-coordinator: end" { if (state==0) { bad=1; exit 3 } state=0; next }
    state==1 { next }
    { print }
    END { if (state==1) exit 4; if (bad==1) exit 5 }
  ' "$cron_prev_file" > "$cron_new_file"; then
    die "CRON_FAILED: malformed existing coordinator cron markers"
  fi
  {
    printf '%s\n' '# ssh-tool-coordinator: begin'
    printf '%s\n' '* * * * * "$HOME/.ssh-tool-coordinator/current/control" ensure >/dev/null 2>&1'
    printf '%s\n' '# ssh-tool-coordinator: end'
  } >> "$cron_new_file"
  if cmp -s "$cron_prev_file" "$cron_new_file" 2>/dev/null; then
    CRON_STATUS=unchanged
    return 0
  fi
  local write_status=0
  if ! crontab - < "$cron_new_file" >/dev/null 2>&1; then
    write_status=1
  fi
  local after_ok=0 after_absent=0
  if crontab -l >"$cron_after_file" 2>"$cron_err_file"; then
    after_ok=1
  elif [ ! -s "$cron_after_file" ] && grep -qi 'no crontab' "$cron_err_file" 2>/dev/null; then
    : > "$cron_after_file"
    after_absent=1
  else
    rollback_warn=1
    die "CRON_FAILED: unable to verify crontab state"
  fi
  if [ "$after_absent" = 0 ] && cmp -s "$cron_after_file" "$cron_new_file"; then
    local begin_count end_count line_count
    begin_count=$(grep -Fxc '# ssh-tool-coordinator: begin' "$cron_after_file" 2>/dev/null || true)
    end_count=$(grep -Fxc '# ssh-tool-coordinator: end' "$cron_after_file" 2>/dev/null || true)
    line_count=$(grep -Fxc '* * * * * "$HOME/.ssh-tool-coordinator/current/control" ensure >/dev/null 2>&1' "$cron_after_file" 2>/dev/null || true)
    if [ "${begin_count:-0}" != 1 ] || [ "${end_count:-0}" != 1 ] || [ "${line_count:-0}" != 1 ]; then
      cron_changed=1
      restore_crontab
      die "CRON_FAILED: crontab verification failed"
    fi
    if [ "$write_status" != 0 ]; then
      cron_changed=1
      restore_crontab
      die "CRON_FAILED: crontab update failed"
    fi
    cron_changed=1
    CRON_STATUS=updated
    return 0
  fi
  if [ "$cron_prev_existed" = 1 ] && [ "$after_absent" = 0 ] && cmp -s "$cron_after_file" "$cron_prev_file"; then
    die "CRON_FAILED: crontab update was not applied"
  fi
  if [ "$cron_prev_existed" = 0 ] && [ "$after_absent" = 1 ]; then
    die "CRON_FAILED: crontab update was not applied"
  fi
  rollback_warn=1
  die "CRON_CONFLICT: crontab changed concurrently"
}

cmd_install() {
  version="${1:-}"
  bin_dir="${2:-}"
  runtime_mode="${3:-}"
  node_path="${4:-}"
  cron_flag="${5:-0}"
  nonce="${6:-}"
  staging="${7:-}"
  root_preexisted="${8:-0}"
  HELPER_SHA="${9:-}"
  shift 9 || true

  case "$version" in ''|*[!0-9a-f]*) die "invalid version" ;; esac
  case "$nonce" in ''|*[!0-9a-f]*) die "invalid nonce" ;; esac
  validate_bin_dir "$bin_dir"
  case "$root_preexisted" in 0|1) ;; *) die "invalid root state" ;; esac
  [ -n "$HOME" ] || die "HOME is not set"

  release_dir="$root/releases/$version"
  current_path="$root/current"
  bin_dir_path="$home/$bin_dir"
  link_path="$bin_dir_path/$HELPER_NAME"
  local pair name sha
  EXPECTED_NAMES=()
  EXPECTED_SHAS=()
  for pair in "$@"; do
    name="${pair%%=*}"
    sha="${pair#*=}"
    case "$name" in ''|/*|*..*|*[!A-Za-z0-9._/-]*) die "invalid manifest entry" ;; esac
    case "$sha" in ''|*[!0-9a-f]*) die "invalid manifest digest" ;; esac
    EXPECTED_NAMES+=("$name")
    EXPECTED_SHAS+=("$sha")
  done
  [ "${#EXPECTED_NAMES[@]}" -gt 0 ] || die "missing manifest entries"
  SHA_TOOL=$(detect_sha_tool)
  [ "$SHA_TOOL" != none ] || die "remote SHA256 tool is unavailable"

  [ -d "$root" ] || die "CONFLICT: coordinator root is missing"
  trap on_exit EXIT
  acquire_install_lock
  mutation_started=1

  # Re-check root layout under the exclusive install lock.
  local entry base
  for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base=${entry##*/}
    case "$base" in
      releases|current|enabled|data|run|service.log|service.log.1|install.lock) ;;
      .staging-*)
        if [ -z "$staging" ] || [ "$entry" != "$staging" ]; then
          die "CONFLICT: conflicting staging directory in coordinator root"
        fi
        ;;
      *) die "CONFLICT: coordinator root contains conflicting entries" ;;
    esac
  done
  if [ -d "$root/releases" ]; then
    for entry in "$root/releases"/* "$root/releases"/.[!.]* "$root/releases"/..?*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      base=${entry##*/}
      if [ "$base" != "$version" ]; then
        die "CONFLICT: conflicting release directories present"
      fi
    done
  fi

  local release_exists=0
  if [ -L "$release_dir" ]; then
    die "CONFLICT: release path is a symbolic link"
  elif [ -d "$release_dir" ]; then
    release_exists=1
  elif [ -e "$release_dir" ]; then
    die "CONFLICT: release path is not a directory"
  fi

  if [ "$release_exists" = 1 ]; then
    verify_dir "$release_dir" 1
    if [ ! -L "$current_path" ]; then
      die "CONFLICT: current link is missing or not a symbolic link"
    fi
    local current_real="" release_real=""
    current_real=$(canonical "$current_path" 2>/dev/null || true)
    release_real=$(canonical "$release_dir" 2>/dev/null || true)
    if [ -z "$current_real" ] || [ "$current_real" != "$release_real" ]; then
      die "CONFLICT: current link points to a different release"
    fi
    if [ -n "$staging" ] && { [ -e "$staging" ] || [ -L "$staging" ]; }; then
      rm -rf "$staging" 2>/dev/null || true
      staging=""
    fi
    idempotent_mode=1
  else
    if [ -L "$current_path" ] || [ -e "$current_path" ]; then
      die "CONFLICT: current link points to a missing or conflicting release"
    fi
    [ -n "$staging" ] && [ -d "$staging" ] || die "CONFLICT: staged release files are missing"
    case "$staging" in
      "$root"/.staging-*) ;;
      *) die "CONFLICT: staged release path is outside the coordinator root" ;;
    esac
    verify_dir "$staging" 0
    if [ ! -d "$root/releases" ]; then
      mkdir "$root/releases"
      chmod 700 "$root/releases"
      created_releases_dir=1
    fi
    mv "$staging" "$release_dir"
    staging=""
    created_release=1
    printf '%s' "$HELPER_CONTENT" > "$release_dir/$HELPER_NAME"
    chmod 700 "$release_dir/$HELPER_NAME"
    local actual=""
    actual=$(file_sha256 "$SHA_TOOL" "$release_dir/$HELPER_NAME" 2>/dev/null || true)
    if [ "$actual" != "$HELPER_SHA" ]; then
      die "VERIFY_FAILED: generated helper content mismatch"
    fi
    chmod 700 "$release_dir"
    local i path
    for i in "${!EXPECTED_NAMES[@]}"; do
      name="${EXPECTED_NAMES[$i]}"
      path="$release_dir/$name"
      case "$name" in
        control|bin/node) chmod 700 "$path" ;;
        *) chmod 600 "$path" ;;
      esac
    done
    if [ -d "$release_dir/bin" ]; then
      chmod 700 "$release_dir/bin"
    fi
    chmod 700 "$root" 2>/dev/null || true
    chmod 700 "$root/releases" 2>/dev/null || true
  fi

  if [ ! -d "$root/run" ]; then
    mkdir "$root/run"
    chmod 700 "$root/run"
    created_run=1
  fi
  if [ ! -d "$root/data" ]; then
    mkdir "$root/data"
    chmod 700 "$root/data"
    created_data=1
  fi
  chmod 700 "$root/run" "$root/data" 2>/dev/null || true

  local node_target=""
  if [ "$runtime_mode" = bundled ]; then
    node_target="$release_dir/bin/node"
    [ -x "$node_target" ] || die "CONFLICT: bundled Node runtime is missing"
  elif [ "$runtime_mode" = target ]; then
    [ -n "$node_path" ] || die "target Node runtime was not recorded"
    node_target=$(canonical "$node_path" 2>/dev/null || true)
    [ -n "$node_target" ] && [ -x "$node_target" ] || die "target Node runtime is not executable"
    local node_file="$root/run/node.path"
    local changed=0
    if [ -f "$node_file" ]; then
      local prev=""
      prev=$(head -n 1 "$node_file" 2>/dev/null || true)
      if [ "$prev" != "$node_target" ]; then
        node_path_backup="$root/run/.node.path.prev.$nonce"
        cp -p "$node_file" "$node_path_backup"
        changed=1
      fi
    else
      created_node_path=1
      changed=1
    fi
    if [ "$changed" = 1 ]; then
      printf '%s\n' "$node_target" > "$root/run/.node.path.tmp.$nonce"
      chmod 600 "$root/run/.node.path.tmp.$nonce"
      mv -f "$root/run/.node.path.tmp.$nonce" "$node_file"
    fi
  else
    die "invalid runtime mode"
  fi
  written_node_path="$node_target"

  if [ "$idempotent_mode" = 0 ]; then
    ln -s "releases/$version" "$root/.current-$nonce"
    mv -f "$root/.current-$nonce" "$current_path"
    created_current=1
    local current_real="" release_real=""
    current_real=$(canonical "$current_path" 2>/dev/null || true)
    release_real=$(canonical "$release_dir" 2>/dev/null || true)
    if [ -z "$current_real" ] || [ "$current_real" != "$release_real" ]; then
      die "CONFLICT: could not verify current release link"
    fi
  fi

  # Isolated health check before exposing or enabling the helper.
  local iso_tag="${nonce:0:4}"
  iso_sock="$root/run/h$iso_tag"
  iso_obs="$root/run/o$iso_tag"
  iso_db="$root/run/h$iso_tag.db"
  iso_log="$root/run/h$iso_tag.log"
  iso_node="$node_target"
  iso_server_path="$release_dir/server-main.js"
  SSH_TOOL_COORDINATOR_SOCKET="$iso_sock" \
    SSH_TOOL_OBSERVER_SOCKET="$iso_obs" \
    SSH_TOOL_COORDINATOR_DB="$iso_db" \
    SSH_TOOL_COORDINATOR_VERSION="$version" \
    "$node_target" "$release_dir/server-main.js" >"$iso_log" 2>&1 &
  iso_pid=$!
  local iso_ready=0 tries=0 iso_out=""
  while [ "$tries" -lt 40 ]; do
    if ! process_alive "$iso_pid"; then
      break
    fi
    if [ -S "$iso_sock" ]; then
      iso_out=$(printf '%s\n' '{"action":"health","protocolVersion":1}' | SSH_TOOL_COORDINATOR_SOCKET="$iso_sock" "$node_target" "$release_dir/remote-helper.js" 2>/dev/null || true)
      case "$iso_out" in
        *'"ok":true'*'"version":"'"$version"'"'*)
          iso_ready=1
          break
          ;;
      esac
    fi
    sleep 0.1
    tries=$((tries + 1))
  done
  if [ "$iso_ready" != 1 ]; then
    cleanup_isolated || true
    die "ISOLATED_HEALTH_FAILED: candidate release did not become healthy"
  fi
  if ! cleanup_isolated; then
    die "ISOLATED_HEALTH_FAILED: isolated process did not stop"
  fi

  # Record whether a healthy service was already running before enabling.
  local control_bin="$root/current/control"
  [ -x "$control_bin" ] || die "CONFLICT: control script is not executable"
  if "$control_bin" status >/dev/null 2>&1; then
    was_running=1
  else
    was_running=0
  fi

  if [ ! -d "$bin_dir_path" ]; then
    mkdir -p "$bin_dir_path"
    chmod 700 "$bin_dir_path" 2>/dev/null || true
    created_bin_dir=1
  fi

  local expected_helper=""
  expected_helper=$(canonical "$root/current/$HELPER_NAME" 2>/dev/null || true)
  [ -n "$expected_helper" ] || die "CONFLICT: installed helper is unavailable"
  if [ -L "$link_path" ]; then
    local link_real=""
    link_real=$(canonical "$link_path" 2>/dev/null || true)
    if [ -z "$link_real" ] || [ "$link_real" != "$expected_helper" ]; then
      die "CONFLICT: foreign helper at $HELPER_NAME link"
    fi
  elif [ -e "$link_path" ]; then
    die "CONFLICT: foreign helper at $HELPER_NAME link"
  else
    ln -s "$root/current/$HELPER_NAME" "$link_path.tmp.$nonce"
    mv -f "$link_path.tmp.$nonce" "$link_path"
    created_link=1
  fi

  local found_helper=""
  found_helper=$(command -v "$HELPER_NAME" 2>/dev/null || true)
  if [ -z "$found_helper" ]; then
    die "HELPER_UNAVAILABLE: helper is not on the non-interactive PATH"
  fi
  case "$found_helper" in
    /*) ;;
    *) die "HELPER_UNAVAILABLE: helper resolves to a non-path command" ;;
  esac
  local found_helper_real=""
  found_helper_real=$(canonical "$found_helper" 2>/dev/null || true)
  if [ -z "$found_helper_real" ] || [ "$found_helper_real" != "$expected_helper" ]; then
    die "CONFLICT: PATH resolves a foreign helper"
  fi

  if [ -e "$root/enabled" ] || [ -L "$root/enabled" ]; then
    if [ ! -f "$root/enabled" ] || [ -L "$root/enabled" ]; then
      die "CONFLICT: enabled marker is not a regular file"
    fi
  else
    : > "$root/enabled"
    chmod 600 "$root/enabled"
    created_enabled=1
  fi

  if [ -f "$root/service.log" ]; then
    :
  else
    : > "$root/service.log"
    chmod 600 "$root/service.log"
    created_service_log=1
  fi

  local health_out="" status_out=""
  ensure_attempted=1
  if ! health_out=$("$control_bin" ensure 2>&1); then
    die "ENSURE_FAILED: coordinator start or health check failed"
  fi
  if ! health_out=$("$control_bin" health 2>&1); then
    die "HEALTH_FAILED: coordinator health check failed"
  fi
  case "$health_out" in
    *'"ok":true'*'"version":"'"$version"'"'*) ;;
    *) die "HEALTH_FAILED: coordinator health check failed" ;;
  esac
  if ! status_out=$("$control_bin" status 2>&1); then
    die "STATUS_FAILED: coordinator status check failed"
  fi
  case "$status_out" in
    "healthy pid="*" version=$version") ;;
    *) die "STATUS_FAILED: coordinator status check failed" ;;
  esac

  local cron_result="none"
  if [ "$cron_flag" = 1 ]; then
    CRON_STATUS=""
    cron_apply
    cron_result="$CRON_STATUS"
  fi

  local pid="${status_out#healthy pid=}"
  pid="${pid%% *}"
  local install_status="installed"
  if [ "$idempotent_mode" = 1 ]; then
    install_status="idempotent"
  fi
  printf 'STATUS=%s\n' "$install_status"
  printf 'VERSION=%s\n' "$version"
  printf 'HEALTH=ok\n'
  printf 'CRON=%s\n' "$cron_result"
  printf 'PID=%s\n' "$pid"
}

cmd_cleanup() {
  local version_arg="${1:-}" nonce_arg="${2:-}" staging_arg="${3:-}" root_created_arg="${4:-0}"
  if [ -L "$root" ]; then
    printf 'CLEANUP=invalid\n'
    return 2
  fi
  if [ ! -d "$root" ]; then
    printf 'CLEANUP=absent\n'
    return 0
  fi
  if [ -e "$root/install.lock" ] || [ -L "$root/install.lock" ]; then
    printf 'CLEANUP=locked\n'
    return 3
  fi
  local removed=0
  if [ -n "$staging_arg" ]; then
    case "$version_arg" in
      ''|*[!0-9a-f]*) printf 'CLEANUP=invalid\n'; return 2 ;;
    esac
    case "$nonce_arg" in
      ''|*[!0-9a-f]*) printf 'CLEANUP=invalid\n'; return 2 ;;
    esac
    local expected_staging="$root/.staging-$version_arg-$nonce_arg"
    if [ "$staging_arg" != "$expected_staging" ]; then
      printf 'CLEANUP=invalid\n'
      return 2
    fi
    if [ -L "$staging_arg" ]; then
      printf 'CLEANUP=invalid\n'
      return 2
    fi
    if [ -d "$staging_arg" ]; then
      if [ -e "$root/install.lock" ] || [ -L "$root/install.lock" ]; then
        printf 'CLEANUP=locked\n'
        return 3
      fi
      if ! rm -rf "$staging_arg" 2>/dev/null; then
        printf 'CLEANUP=failed\n'
        return 1
      fi
      removed=1
    fi
  fi
  if [ "$root_created_arg" = 1 ] && [ -d "$root" ] && [ ! -L "$root" ]; then
    if [ -e "$root/install.lock" ] || [ -L "$root/install.lock" ]; then
      printf 'CLEANUP=locked\n'
      return 3
    fi
    if rmdir "$root" 2>/dev/null; then
      printf 'CLEANUP=removed-empty-root\n'
      return 0
    fi
  fi
  if [ "$removed" = 1 ]; then
    printf 'CLEANUP=staging-removed\n'
    return 0
  fi
  printf 'CLEANUP=nothing\n'
  return 0
}

mode="${1:-}"
if [ "$#" -gt 0 ]; then
  shift
fi
case "$mode" in
  probe) cmd_probe "$@" ;;
  install) cmd_install "$@" ;;
  cleanup) cmd_cleanup "$@" ;;
  *) printf 'ERROR: unknown installer mode\n' >&2; exit 2 ;;
esac
