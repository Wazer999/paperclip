# Single-node lab

This profile targets one company on a **dedicated Debian 13 host** with systemd, cgroup v2, ext4 and working Kubernetes user namespaces. Keep the node and its admin ports off public networks. Use a provider firewall before installation. Only SSH should be reachable remotely. Docker port publishing can bypass local firewall front ends.

## Build and installation

Use the branch based on v2026.1214.0. On a Linux build machine with Node 24, pnpm 9.15.4 and this checkout, run from the repository root:

```bash
pnpm install --frozen-lockfile --ignore-scripts
cd packages/plugins/sandbox-providers/kubernetes/deploy
bash build.sh
```

Transfer the resulting deploy directory including bundle and the generated server source file to a fresh root-owned /opt/pc-runtime. Exclude .env, driver and any *.config files. Keep the parent directory root-owned. Do not copy Git credentials into the deployment.

```bash
cd /opt/pc-runtime
sudo bash install.sh
sudo docker compose ps
sudo kubectl get pods -A
```

The installer pins K3s v1.35.11+k3s1, Cilium 1.20.5, Agent Sandbox v0.5.6 (serves v1alpha1), Helm 3.19.0 and the Paperclip 2026.1214.0 image. It rebuilds the server runtime after replacing its harness placement module. It assumes a clean node. Do not reuse an existing cluster. The installer does not configure the provider firewall, TLS termination or backups.

The board initially binds to loopback. Forward port 3100 over SSH and claim the first administrator at http://localhost:3100. To allow agent callbacks set BIND_ADDRESS in .env to a **private, non-public node IPv4 address** reachable from pods, then recreate the server with docker compose up -d. Forward the board to that same private address. Do not publish 3100 to the Internet. On a public-only VDS, provision a private interface before enabling callbacks.

## Enable agents

Create the company and agents on the board. The deployment worker reads driver/profile.json and a scoped kubeconfig on every call. An unknown agent cannot acquire a lease. Run once per approved agent, substituting actual UUIDs. Repeat with the same sizes after changes.

```bash
sudo env PERSONAL_MIB=2048 TEAM_MIB=4096 COMPANY_MIB=1024 bash enroll.sh "$COMPANY_ID" "$AGENT_ID" dev
sudo bash packages.sh "$COMPANY_ID" "$AGENT_ID"  # optional Debian HTTPS
sudo systemctl status pc-driver-refresh.timer
```

Omit the team argument to deny team access. Omit COMPANY_MIB to deny company access. New leases use the updated grants. Stop running leases before revoking access. The timer rotates a 24-hour service account token every eight hours. Re-enroll after a node IP change. Protect .env, driver, all Docker volumes, /var/lib/pc-volumes and the K3s datastore. The driver can create workloads and exec in its namespace. Never give its kubeconfig to agents.

The base image supplies Node, sudo, git and tini. Install the selected harness in a derived image, import it with docker save piped to k3s ctr images import and set selfHosted.image in driver/profile.json to its versioned tag. Use the same architecture as the node. For example, for the release's Pi adapter:

```bash
sudo docker build -t localhost/pc-pi:1 - <<'EOF'
FROM localhost/pc-agent:1
USER root
RUN npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@0.74.0
USER 1000:1000
EOF
sudo docker save localhost/pc-pi:1 | sudo k3s ctr images import -
sudo k3s ctr images label localhost/pc-pi:1 io.cri-containerd.pinned=pinned
```

Configure the provider and use the board's lifecycle retry after provisioning. Forced placement selects Kubernetes automatically. The image must provide each selected local harness and its native dependencies. The release includes local Codex, Claude, Gemini, Grok, Hermes, Kimi, OpenCode, Pi and Cursor execution paths, alongside Process, Paperclip Runner and service adapters. One company consumes one image in this profile. An optional adapters registry can constrain the supported types. Supply complete entries including runtimeImage. Gateway and cloud adapters keep their existing service protocols.

Pin the active locally imported image so kubelet can reclaim unused images without losing the runtime for future pods. After changing images, wait for the old pods to finish before clearing the old image label with k3s ctr images label OLD_IMAGE io.cri-containerd.pinned-.

## Storage, security and verification

Paperclip normally deletes the Sandbox after a release. The controller also expires each Sandbox at its requested deadline or at the configured lease limit, whichever comes first. Set podActivityDeadlineSec in driver/profile.json to change the default one-hour limit. For login support, the selected adapter and provider still need their normal authentication configuration.

- The namespace uses baseline admission and restricted auditing. The Sandbox template uses hostUsers false, UID 1000, RuntimeDefault seccomp, no service account token, a writable container layer and scoped sudo. Check /proc/self/uid_map before enabling work. Stop if namespace root maps to host UID 0.
- Personal ext4 filesystems back /home/paperclip, /workspace and /opt/agent-tools. Each shared filesystem has its own cap. The files are preallocated on disk. Set sizes before first use. Never delete or recreate a volume to resize it. Retain the fstab entries. Back up while quiescent.
- Put user tools under /opt/agent-tools/bin or ~/.local/bin. Changes to /etc, apt installs, /tmp and other container paths disappear on replacement. Put required packages in EXTRA_PACKAGES at build time and add system configuration to the Dockerfile. Rebuild under a new image tag before switching the profile. There is no automatic replay of arbitrary apt operations.
- defaultResources.limits at the top level of driver/profile.json controls cpu, memory and ephemeral-storage. Defaults are 1, 1Gi and 1Gi. Kubelet enforces ephemeral storage through eviction. Only the ext4 volumes produce synchronous ENOSPC. The 15% node reserve is a provisioning and eviction threshold. Monitor df -h, kubectl describe node and docker system df. Docker logs rotate and kubelet collects unused images. Never prune volumes.
- Only explicit network grants apply. api.sh allows the node's TCP 3100 callback and packages.sh allows DNS for deb.debian.org and HTTPS to resolved IPs. FQDN policy is IP based and shared CDN IPs can serve other names. For provider or MCP access use a dedicated restricted endpoint. Never grant a general-purpose proxy. Provider credentials and provider egress are not provisioned by this installer.
- check.mjs is a direct plugin smoke test for disposable identities. Run it beside plugin.js with a temporary kubeconfig from access.sh and two provisioned agents in the same team with company access. Use node check.mjs COMPANY_UUID AGENT_UUID TEAM SECOND_AGENT_UUID. TEST_EMPTY_VOLUME=1 fills a dedicated test filesystem of at most 256 MiB. Never enable that option on working data. TEST_APT=1 requires packages.sh for the first identity. A successful smoke test does not qualify a model or autonomous team.
