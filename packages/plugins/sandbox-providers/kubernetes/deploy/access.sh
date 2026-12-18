#!/bin/bash
# Issue a short-lived, namespace-scoped operator credential for the plugin.
set -euo pipefail
ns=paperclip-${1:?company UUID}
[[ $ns =~ ^paperclip-[0-9a-f-]{36}$ ]]
kubectl -n "$ns" apply -f - >&2 <<EOF
apiVersion: v1
kind: ServiceAccount
metadata: {name: pc-driver}
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: pc-driver}
rules:
  - apiGroups: ["agents.x-k8s.io"]
    resources: ["sandboxes"]
    verbs: ["create", "get", "delete", "list", "update"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "delete"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create", "get"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["create", "delete"]
  - apiGroups: [""]
    resources: ["persistentvolumeclaims"]
    verbs: ["create", "get"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["networkpolicies"]
    verbs: ["create", "get", "delete"]
  - apiGroups: ["cilium.io"]
    resources: ["ciliumnetworkpolicies"]
    verbs: ["create", "get", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: pc-driver}
subjects: [{kind: ServiceAccount, name: pc-driver, namespace: $ns}]
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: pc-driver}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: $ns-reader}
rules:
  - apiGroups: [""]
    resources: ["namespaces"]
    resourceNames: ["$ns"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: {name: $ns-reader}
subjects: [{kind: ServiceAccount, name: pc-driver, namespace: $ns}]
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: $ns-reader}
EOF
umask 077
token=$(kubectl -n "$ns" create token pc-driver --duration=24h)
ca=$(kubectl config view --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
out=$(mktemp "./$ns.XXXXXX")
trap 'rm -f "$out"' EXIT
cat > "$out" <<EOF
apiVersion: v1
kind: Config
clusters:
- name: local
  cluster:
    server: https://${2:-127.0.0.1}:6443
    certificate-authority-data: $ca
users:
- name: driver
  user:
    token: $token
contexts:
- name: pc
  context: {cluster: local, user: driver, namespace: $ns}
current-context: pc
EOF
mv -f "$out" "$ns.config"
