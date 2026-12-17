#!/bin/bash
# Optional Debian HTTPS package access for one agent.
set -euo pipefail
uuid='^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$'
[[ $1 =~ $uuid && $2 =~ $uuid ]]
kubectl -n "paperclip-$1" apply -f - <<EOF
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata: {name: apt-$2}
spec:
  endpointSelector:
    matchLabels: {paperclip.io/agent-id: "$2"}
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s:k8s-app: kube-dns
      toPorts:
        - ports:
            - {port: "53", protocol: UDP}
            - {port: "53", protocol: TCP}
          rules:
            dns:
              - matchName: deb.debian.org
    - toFQDNs:
        - matchName: deb.debian.org
      toPorts:
        - ports: [{port: "443", protocol: TCP}]
EOF
