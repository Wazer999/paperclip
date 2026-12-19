#!/bin/bash
# Keep the timer and its executable in a root-owned directory.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 && $1 =~ ^[0-9a-f-]{36}$ && $2 =~ ^[0-9.]+$ ]]
[[ -d driver && ! -L driver ]]
exec 9>/run/pc-driver-refresh.lock
flock -x 9
bash access.sh "$1" "$2"
install -o root -g 1000 -m 640 "paperclip-$1.config" driver/kubeconfig.new
mv -f driver/kubeconfig.new driver/kubeconfig
rm -f "paperclip-$1.config"
