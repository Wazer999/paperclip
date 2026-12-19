#!/bin/bash
# Dedicated Debian 13 host only. Run after building the bundle.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 && -s bundle/dist/worker.js && -s bundle/dist/manifest.js ]]
arch=$(dpkg --print-architecture)
[[ $arch == amd64 || $arch == arm64 ]]
apt-get update
apt-get install -y --no-install-recommends docker.io docker-cli docker-compose curl openssl ca-certificates iptables jq
systemctl enable --now docker
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
if ! command -v k3s >/dev/null; then
  curl -fsSL https://get.k3s.io -o "$temp/k3s.sh"
  INSTALL_K3S_VERSION=v1.35.11+k3s1 sh "$temp/k3s.sh" server \
    --flannel-backend=none --disable-network-policy --disable=traefik,servicelb,local-storage \
    --kubelet-arg=image-gc-high-threshold=80 --kubelet-arg=image-gc-low-threshold=70 \
    '--kubelet-arg=eviction-hard=nodefs.available<15%,imagefs.available<15%,memory.available<300Mi,nodefs.inodesFree<5%'
fi
if ! command -v helm >/dev/null; then
  (
    cd "$temp"
    archive=helm-v3.19.0-linux-$arch.tar.gz
    curl -fsSLO "https://get.helm.sh/$archive"
    curl -fsSL "https://get.helm.sh/$archive.sha256sum" | sha256sum -c -
    tar xf "$archive"
    install "linux-$arch/helm" /usr/local/bin/helm
  )
fi
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
helm upgrade --install cilium cilium --repo https://helm.cilium.io -n kube-system \
  --version 1.20.5 --set operator.replicas=1 --set ipam.mode=kubernetes --set kubeProxyReplacement=false --wait --timeout 10m
kubectl apply -f https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v0.5.6/sandbox.yaml
kubectl -n agent-sandbox-system rollout status deployment/agent-sandbox-controller --timeout=300s
docker build --build-arg EXTRA_PACKAGES="${EXTRA_PACKAGES:-}" -t localhost/pc-agent:4 -f Dockerfile .
docker save localhost/pc-agent:4 | k3s ctr images import -
k3s ctr images label localhost/pc-agent:4 io.cri-containerd.pinned=pinned
umask 077
if [[ ! -e .env ]]; then
  for key in DB_PASSWORD BETTER_AUTH_SECRET ACTION_SECRET; do
    echo "$key=$(openssl rand -hex 32)"
  done >.env
fi
install -d -m 750 -o root -g 1000 driver
if [[ ! -e driver/profile.json ]]; then
  echo '{"selfHosted":{"restorePackages":true,"personalMiB":2048,"maxPodAgeSec":3600,"aptCacheMaxMiB":128},"adapters":[{"adapterType":"process","runtimeImage":"localhost/pc-agent:4"}]}' > driver/profile.json
  chown root:1000 driver/profile.json
  chmod 640 driver/profile.json
fi
docker compose build server
docker compose up -d --pull missing
