#!/bin/bash
set -euo pipefail
export LC_ALL=C
state_dir=/var/lib/paperclip-packages
manifest=$state_dir/manual
runtime=/run/paperclip-apt
last=$runtime/manual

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
      timeout 35s apt-get -o Acquire::https::Timeout=10 -o Acquire::Retries=2 update --error-on=any
      timeout 60s apt-get -o Acquire::https::Timeout=10 -o Acquire::Retries=2 install -y -- "${packages[@]}"
    fi
    apt-mark showmanual | sort -u > "$tmp/current"
    mv -fT -- "$tmp/current" "$last"
    ;;
  record)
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
