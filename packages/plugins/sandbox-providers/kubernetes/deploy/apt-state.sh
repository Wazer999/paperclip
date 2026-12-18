#!/bin/bash
set -euo pipefail
export LC_ALL=C
state_dir=/var/lib/paperclip-packages
manifest=$state_dir/manual
runtime=/run/paperclip-apt
last=$runtime/manual
archives=$state_dir/archives

prune_archives() {
  # APT can preserve a mirror's Last-Modified timestamp. Use local inode age
  # so a newly downloaded older Debian package is not pruned immediately.
  find "$archives" -maxdepth 1 -type f -name '*.deb' -ctime +30 -delete
  local remaining bytes file capacity limit
  capacity=$(df -B1 --output=size -- "$state_dir" | tail -n1)
  limit=$((capacity / 4))
  (( limit <= 128 * 1024 * 1024 )) || limit=$((128 * 1024 * 1024))
  remaining=$(du -sb -- "$archives" | cut -f1)
  while read -r _ bytes file; do
    (( remaining > limit )) || break
    rm -f -- "$file"
    remaining=$((remaining - bytes))
  done < <(find "$archives" -maxdepth 1 -type f -name '*.deb' -printf '%C@ %s %p\n' | sort -n)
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

case "${1:?expected restore or record}" in
  restore)
    install -d -m 0755 -- "$runtime"
    install -d -m 0755 -- "$archives"
    cat >/etc/apt/apt.conf.d/99paperclip-cache <<EOF
Dir::Cache::archives "$archives";
APT::Keep-Downloaded-Packages "true";
Binary::apt::APT::Keep-Downloaded-Packages "true";
EOF
    # Do not let the APT hook record a partially restored package set.
    rm -f -- "$last"
    tmp=$(mktemp -d "$runtime/restore.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    exec 9>>"$state_dir/.lock"
    flock -s 9
    read_manifest > "$tmp/requested"
    flock -u 9
    apt-mark showmanual | sort -u > "$tmp/current"
    comm -23 "$tmp/requested" "$tmp/current" > "$tmp/missing"
    mapfile -t packages < "$tmp/missing"
    if (( ${#packages[@]} )); then
      export DEBIAN_FRONTEND=noninteractive
      run_timed update "${2:-120}" apt-get -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update --error-on=any
      run_timed restore "${3:-600}" apt-get -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y -- "${packages[@]}"
    fi
    apt-mark showmanual | sort -u > "$tmp/current"
    mv -fT -- "$tmp/current" "$last"
    ;;
  record)
    [[ -d $archives ]] && prune_archives
    [[ -f $last ]] || exit 0
    exec 9>>"$state_dir/.lock"
    flock -x 9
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
