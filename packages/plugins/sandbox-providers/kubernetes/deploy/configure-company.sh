#!/bin/bash
# Configure one company's namespace and node credential. Agents enroll on demand.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 && $PWD =~ ^/[a-zA-Z0-9_./-]+$ && $(stat -c %u .) == 0 ]]
exec 9>/run/pc-configure-company.lock
flock -x 9
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
company=${1:?company UUID}
[[ $company =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]
ns=paperclip-$company
if [[ -f driver/company && $(cat driver/company) != "$company" ]]; then
  echo "This deployment is already bound to another company" >&2
  exit 1
fi
node=$(kubectl get nodes -o json | jq -er '
  [.items[0].status.addresses[] | select(.type=="InternalIP") | .address | select(contains(":") | not)][0]')
[[ $node =~ ^[0-9.]+$ ]]
if [[ -z $(kubectl get ns "$ns" --ignore-not-found -o name) ]]; then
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
kubectl get ns "$ns" -o json | jq -e --arg company "$company" '
  .metadata.labels["paperclip.io/company-id"] == $company and .metadata.labels["paperclip.io/runtime"] == "userns"
' >/dev/null
kubectl -n "$ns" apply -f - <<EOF
apiVersion: v1
kind: ServiceAccount
metadata: {name: paperclip-tenant-sa}
automountServiceAccountToken: false
EOF
echo "$company" >driver/company
bash refresh.sh "$company" "$node"
cat > /etc/systemd/system/pc-driver-refresh.service <<EOF
[Unit]
After=k3s.service
[Service]
Type=oneshot
WorkingDirectory=$PWD
ExecStart=/bin/bash $PWD/refresh.sh $company $node
EOF
cat > /etc/systemd/system/pc-driver-refresh.timer <<EOF
[Timer]
OnBootSec=5min
OnUnitActiveSec=8h
[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/pc-quota-volumes.service <<EOF
[Unit]
Description=Paperclip quota-backed local volumes
After=k3s.service
Wants=k3s.service
[Service]
Environment=KUBECONFIG=/etc/rancher/k3s/k3s.yaml
WorkingDirectory=$PWD
ExecStart=/bin/bash $PWD/provision.sh $company
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now pc-driver-refresh.timer pc-quota-volumes.service
systemctl restart pc-quota-volumes.service
