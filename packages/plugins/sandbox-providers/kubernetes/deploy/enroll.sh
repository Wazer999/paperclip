#!/bin/bash
# Add an existing agent on a single-company deployment. Run from a root-owned copy.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 && $PWD =~ ^/[a-zA-Z0-9_./-]+$ && $(stat -c %u .) == 0 ]]
exec 9>/run/pc-enroll.lock
flock -x 9
company=${1:?company UUID}
agent=${2:?agent UUID}
team=${3:-}
node=$(kubectl get nodes -o json | jq -er '
  [.items[0].status.addresses[] | select(.type=="InternalIP") | .address | select(contains(":") | not)][0]')
[[ $node =~ ^[0-9.]+$ ]]
if [[ -f driver/company && $(cat driver/company) != "$company" ]]; then
  echo "This deployment is already bound to another company" >&2
  exit 1
fi
bash provision.sh "$company" "$agent" "$team"
echo "$company" >driver/company
bash api.sh "$company" "$agent"
bash refresh.sh "$company" "$node"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
jq --arg agent "$agent" --arg team "$team" --arg share "${COMPANY_MIB:-0}" '
 .selfHosted.agents[$agent] = (
   (if $team != "" then {team:$team} else {} end) +
   (if $share != "0" then {company:true} else {} end)
 )' driver/profile.json >"$tmp"
install -o root -g 1000 -m 640 "$tmp" driver/profile.new
mv driver/profile.new driver/profile.json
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
systemctl daemon-reload
systemctl enable --now pc-driver-refresh.timer
