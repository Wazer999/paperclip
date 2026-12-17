#!/bin/bash
# Bind quota-backed local volumes requested by Paperclip. Runs only on the node.
set -euo pipefail
cd "$(dirname "$0")"
company=${1:?company UUID}
uuid='[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}'
[[ $EUID == 0 && $company =~ ^$uuid$ ]]
ns=paperclip-$company
base=/var/lib/pc-volumes/$company
node=$(kubectl get nodes -o jsonpath='{.items[*].metadata.labels.kubernetes\.io/hostname}')
[[ $node =~ ^[a-z0-9][a-z0-9.-]*$ ]]
install -d -m 700 "$base"

provision_claim() {
  local name=$1 uid=$2 requested=$3 kind size file path source pv entry pending
  [[ $uid =~ ^$uuid$ ]] || return 1
  case "$name" in
    pc-company) kind=companyMiB ;;
    pc-workspace-*) [[ ${name#pc-workspace-} =~ ^$uuid$ ]] || return 1; kind=workspaceMiB ;;
    pc-*) [[ ${name#pc-} =~ ^$uuid$ ]] || return 1; kind=personalMiB ;;
    *) return 1 ;;
  esac
  size=$(jq -er --arg kind "$kind" '.selfHosted[$kind] // (if $kind == "personalMiB" then 2048 else empty end)' driver/profile.json) || return 1
  [[ $size =~ ^[1-9][0-9]{1,4}$ ]] && ((size >= 64)) || return 1
  if [[ $requested != "${size}Mi" ]]; then
    (( size % 1024 == 0 )) && [[ $requested == "$((size / 1024))Gi" ]] || return 1
  fi
  file=$base/$name.img path=$base/$name pv=$company-$name
  if [[ -L $file || -L $path ]]; then return 1; fi
  if [[ ! -e $file ]]; then
    local total free
    read -r total free < <(df -BM --output=size,avail "$base" | tail -1 | tr -d M)
    ((free - size > total * 15 / 100)) || { echo "Insufficient disk reserve for $name" >&2; return 1; }
    pending=$(mktemp "$base/.volume.XXXXXX") || return 1
    if ! fallocate -l "${size}M" "$pending" || ! mkfs.ext4 -q -m 0 -E nodiscard "$pending"; then
      rm -f -- "$pending"
      return 1
    fi
    if ! mv -T -- "$pending" "$file"; then
      rm -f -- "$pending"
      return 1
    fi
  fi
  [[ -f $file && $(stat -c %s -- "$file") == "$((size * 1048576))" ]] || return 1
  mkdir -p -- "$path" || return 1
  entry="$file $path ext4 loop,nodev,nosuid 0 0"
  if ! grep -Fxq "$entry" /etc/fstab; then echo "$entry" >> /etc/fstab || return 1; fi
  mountpoint -q "$path" || mount "$path" || return 1
  source=$(findmnt -rn -o SOURCE --mountpoint "$path") || return 1
  losetup -j "$file" | cut -d: -f1 | grep -Fxq "$source" || return 1

  if [[ $kind == personalMiB ]]; then
    local directory
    for directory in home workspace tools; do
      if [[ ! -e $path/$directory && ! -L $path/$directory ]]; then
        install -o 1000 -g 1000 -m 750 -d -- "$path/$directory" || return 1
      fi
    done
  else
    chown 1000:1000 -- "$path" || return 1
  fi
  local existing
  existing=$(kubectl get pv "$pv" --ignore-not-found -o json) || return 1
  if [[ -n $existing ]]; then
    # Retain data and fail closed if a PVC was deleted and recreated.
    jq -e --arg uid "$uid" --arg path "$path" \
      '.spec.claimRef.uid == $uid and .spec.local.path == $path' <<<"$existing" >/dev/null
    return
  fi
  kubectl create -f - <<EOF
apiVersion: v1
kind: PersistentVolume
metadata: {name: $pv}
spec:
  capacity: {storage: ${size}Mi}
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
  claimRef: {name: $name, namespace: $ns, uid: $uid}
  local: {path: $path}
  nodeAffinity:
    required:
      nodeSelectorTerms:
        - matchExpressions:
            - {key: kubernetes.io/hostname, operator: In, values: ["$node"]}
EOF
}

# The initial watch emits current PVCs. An API timeout relists pending PVCs,
# including any that could not be allocated before disk space was freed.
kubectl -n "$ns" get pvc -l paperclip.io/storage=local-quota --watch --output-watch-events \
  --request-timeout=60s -o json |
jq -r --unbuffered '
  select(.type == "ADDED" or .type == "MODIFIED") | .object |
  select(.metadata.deletionTimestamp == null and (.status.phase // "Pending") == "Pending"
    and .spec.storageClassName == "" and (.spec.volumeName // "") == "") |
  [.metadata.name, .metadata.uid, .spec.resources.requests.storage] | @tsv
' | while IFS=$'\t' read -r name uid requested; do
  provision_claim "$name" "$uid" "$requested" || echo "Quota-backed volume remains pending: $name" >&2
done
