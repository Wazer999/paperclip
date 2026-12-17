#!/bin/bash
# Allow only the Paperclip callback port on the single node.
set -euo pipefail
uuid='^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$'
[[ $1 =~ $uuid && $2 =~ $uuid ]]
kubectl -n "paperclip-$1" apply -f - <<EOF
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata: {name: api-$2}
spec:
  endpointSelector:
    matchLabels: {paperclip.io/agent-id: "$2"}
  egress:
    - toEntities: [host]
      toPorts:
        - ports: [{port: "3100", protocol: TCP}]
EOF
