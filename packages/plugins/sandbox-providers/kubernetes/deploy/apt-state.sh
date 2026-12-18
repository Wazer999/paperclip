#!/bin/bash
set -euo pipefail
export LC_ALL=C
state_dir=/var/lib/paperclip-packages
manifest=$state_dir/manual
runtime=/run/paperclip-apt
last=$runtime/manual
archives=$state_dir/archives
cache_cap=$runtime/cache-max-mib

# These entry points serialize the default apt and apt-get CLI with startup
# restoration on this agent's PVC. The dpkg hook only takes the manifest lock.
case "${0##*/}" in
  apt|apt-get)
    binary=/usr/bin/${0##*/}
    if [[ ! -f $cache_cap ]]; then exec "$binary" "$@"; fi
    exec /usr/local/bin/paperclip-apt-state transaction "$binary" "$@"
    ;;
esac

lock_transaction() {
  local status
  flock --exclusive --close --wait 45 --conflict-exit-code 75 "$state_dir/.transaction" \
    /usr/local/bin/paperclip-apt-state "$@" || {
    status=$?
    if (( status == 75 )); then echo "Timed out waiting for the agent APT volume after 45s" >&2; fi
    return "$status"
  }
}

prune_archives() {
  # APT can preserve a mirror's Last-Modified timestamp. Use local inode age
  # so a newly downloaded older Debian package is not pruned immediately.
  find "$archives" -maxdepth 1 -type f -name '*.deb' -ctime +30 -delete
  local remaining bytes file capacity limit
  capacity=$(df -B1 --output=size -- "$state_dir" | tail -n1)
  limit=$((capacity / 4))
  local configured=$(( $(cat -- "$cache_cap") * 1024 * 1024 ))
  (( limit <= configured )) || limit=$configured
  remaining=$(du -sb -- "$archives" | cut -f1)
  while read -r _ bytes file; do
    (( remaining > limit )) || break
    rm -f -- "$file"
    remaining=$((remaining - bytes))
  done < <(find "$archives" -maxdepth 1 -type f -name '*.deb' -printf '%C@ %s %p\n' | sort -n)
}

prune_if_idle() {
  # APT takes POSIX fcntl locks on archives/lock. An OFD lock conflicts
  # with them, including when apt was invoked via its absolute path.
  local status
  flock --fcntl --exclusive --nonblock --close --conflict-exit-code 75 "$archives/lock" \
    /usr/local/bin/paperclip-apt-state prune-locked || {
    status=$?
    (( status == 75 )) || return "$status"
  }
}

run_timed() {
  local stage=$1 seconds=$2 status
  shift 2
  timeout --kill-after=5s "${seconds}s" "$@" || {
    status=$?
    printf 'APT %s failed (exit %s, timeout %ss)\n' "$stage" "$status" "$seconds" >&2
    return "$status"
  }
}

read_manifest() {
  if [[ ! -e $manifest && ! -L $manifest ]]; then
    return
  fi
  if [[ -L $manifest || ! -f $manifest ]] ||
     [[ $(stat -c %s -- "$manifest") -gt 65536 ]] ||
     grep -qvE '^[a-z0-9][a-z0-9.+-]+(:[a-z0-9][a-z0-9-]*)?$' "$manifest"; then
    echo "Invalid persisted APT package list" >&2
    return 1
  fi
  sort -u -- "$manifest"
}

case "${1:?expected APT state operation}" in
  version) echo 2 ;;
  restore)
    install -d -m 0755 -- "$runtime"
    install -d -m 0755 -- "$archives"
    cat >/etc/apt/apt.conf.d/99paperclip-cache <<EOF
Dir::Cache::archives "$archives";
APT::Keep-Downloaded-Packages "true";
Binary::apt::APT::Keep-Downloaded-Packages "true";
EOF
    printf '%s\n' "${4:-128}" > "$cache_cap"
    lock_transaction restore-locked "${2:-120}" "${3:-600}"
    ;;
  restore-locked)
    # Do not let the APT hook record a partially restored package set.
    rm -f -- "$last"
    tmp=$(mktemp -d "$runtime/restore.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    exec 9>>"$state_dir/.lock"
    flock -s -w 5 9 || { echo "Timed out reading the agent APT manifest" >&2; exit 1; }
    read_manifest > "$tmp/requested"
    flock -u 9
    apt-mark showmanual | sort -u > "$tmp/current"
    comm -23 "$tmp/requested" "$tmp/current" > "$tmp/missing"
    mapfile -t packages < "$tmp/missing"
    if (( ${#packages[@]} )); then
      export DEBIAN_FRONTEND=noninteractive
      run_timed update "$2" /usr/bin/apt-get -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update --error-on=any
      run_timed restore "$3" /usr/bin/apt-get -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y -- "${packages[@]}"
    fi
    apt-mark showmanual | sort -u > "$tmp/current"
    prune_if_idle
    mv -fT -- "$tmp/current" "$last"
    ;;
  transaction)
    shift
    lock_transaction transaction-locked "$@"
    ;;
  transaction-locked)
    shift
    status=0
    "$@" || status=$?
    prune_if_idle || { if (( status == 0 )); then exit 1; fi; }
    exit "$status"
    ;;
  prune-locked) prune_archives ;;
  record)
    [[ -f $last ]] || exit 0
    exec 9>>"$state_dir/.lock"
    flock -x -w 5 9 || { echo "Timed out recording the agent APT manifest" >&2; exit 1; }
    tmp=$(mktemp -d "$state_dir/.record.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    apt-mark showmanual | sort -u > "$tmp/current"
    read_manifest > "$tmp/saved"
    # Merge this transaction's additions and removals so another sandbox
    # using the same volume cannot overwrite unrelated package changes.
    comm -23 "$tmp/current" "$last" > "$tmp/added"
    comm -23 "$last" "$tmp/current" > "$tmp/removed"
    sort -u "$tmp/saved" "$tmp/added" > "$tmp/desired"
    comm -23 "$tmp/desired" "$tmp/removed" > "$tmp/next"
    mv -fT -- "$tmp/next" "$manifest"
    cp -- "$tmp/current" "$last"
    ;;
  *) exit 2 ;;
esac
