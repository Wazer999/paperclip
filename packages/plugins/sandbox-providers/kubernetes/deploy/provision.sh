#!/bin/bash
# Run as root on a dedicated single-node cluster.
set -euo pipefail
uuid='^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$'
company=$1 agent=$2 team=${3:-}
[[ $company =~ $uuid && $agent =~ $uuid ]]
[[ -z $team || $team =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]]
ns=paperclip-$company
node=$(kubectl get nodes -o jsonpath='{.items[*].metadata.labels.kubernetes\.io/hostname}')
[[ -n $node && $node != *" "* ]]
if ! kubectl get ns "$ns" >/dev/null 2>&1; then
kubectl create -f - <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $ns
  labels:
    paperclip.io/company-id: "$company"
    paperclip.io/runtime: userns
    pod-security.kubernetes.io/enforce: baseline
    pod-security.kubernetes.io/audit: restricted
EOF
fi
[[ $(kubectl get ns "$ns" -o jsonpath='{.metadata.labels.paperclip\.io/runtime}') == userns ]]
kubectl -n "$ns" apply -f - <<EOF
apiVersion: v1
kind: ServiceAccount
metadata: {name: paperclip-tenant-sa}
automountServiceAccountToken: false
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: deny-all}
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
EOF
# No network access until an administrator grants specific destinations.
if ! kubectl -n "$ns" get cnp pc-"$agent" >/dev/null 2>&1; then
kubectl -n "$ns" create -f - <<EOF
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata: {name: pc-$agent}
spec:
  endpointSelector:
    matchLabels: {paperclip.io/agent-id: "$agent"}
  ingressDeny:
    - fromEntities: [all]
EOF
fi
base=/var/lib/pc-volumes/$company
install -d -m 700 "$base"
volume() {
  local name=pc-$1 size=$2
  local path=$base/$name file=$base/$name.img
  [[ $size =~ ^[1-9][0-9]{0,4}$ ]]
  mkdir -p "$path"
  if [[ ! -e $file ]]; then
    read -r total free < <(df -BM --output=size,avail "$base" | tail -1 | tr -d M)
    (( free - size > total * 15 / 100 )) || { echo "Insufficient disk reserve" >&2; exit 1; }
    (set -C; : >"$file")
    fallocate -l "${size}M" "$file"
    mkfs.ext4 -q -m 0 -E nodiscard "$file"
  fi
  [[ $(stat -c %s "$file") == $((size * 1048576)) ]]
  entry="$file $path ext4 loop,nodev,nosuid 0 0"
  grep -Fxq "$entry" /etc/fstab || echo "$entry" >>/etc/fstab
  mountpoint -q "$path" || mount "$path"
  [[ $(findmnt -no FSTYPE "$path") == ext4 ]]
  if [[ $1 == "$agent" ]]; then
    for dir in home workspace tools; do
      if [[ ! -e $path/$dir && ! -L $path/$dir ]]; then
        install -o 1000 -g 1000 -m 750 -d "$path/$dir"
      fi
    done
  else
    chown 1000:1000 "$path"
  fi
  kubectl apply -f - <<EOF
apiVersion: v1
kind: PersistentVolume
metadata: {name: $company-$name}
spec:
  capacity: {storage: ${size}Mi}
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
  claimRef: {name: $name, namespace: $ns}
  local: {path: $path}
  nodeAffinity:
    required:
      nodeSelectorTerms:
        - matchExpressions:
            - {key: kubernetes.io/hostname, operator: In, values: ["$node"]}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $name, namespace: $ns}
spec:
  storageClassName: ""
  volumeName: $company-$name
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: ${size}Mi}}
EOF
}
volume "$agent" "${PERSONAL_MIB:-2048}"
if [[ -n $team ]]; then volume "team-$team" "${TEAM_MIB:-4096}"; fi
if [[ ${COMPANY_MIB:-0} != 0 ]]; then volume company "$COMPANY_MIB"; fi
