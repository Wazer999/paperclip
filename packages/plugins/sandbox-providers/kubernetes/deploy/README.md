# Single-node lab

This profile targets one company on a **dedicated Debian 13 host** with systemd, cgroup v2, ext4 and working Kubernetes user namespaces. Keep the node and its admin ports off public networks. Use a provider firewall before installation. Only SSH should be reachable remotely. Docker port publishing can bypass local firewall front ends.

## Build and installation

On a Linux build machine with Node 24, pnpm 9.15.4 and this checkout, run from the repository root:

```bash
pnpm install --frozen-lockfile --ignore-scripts
cd packages/plugins/sandbox-providers/kubernetes/deploy
bash build.sh
```

Transfer the resulting deploy directory including bundle and server-release.patch to a fresh root-owned /opt/pc-runtime. Exclude .env, driver and any *.config files. Keep the parent directory root-owned. Do not copy Git credentials into the deployment.

```bash
cd /opt/pc-runtime
sudo bash install.sh
sudo docker compose ps
sudo kubectl get pods -A
```

The installer pins K3s v1.35.11+k3s1, Cilium 1.20.5, Agent Sandbox v0.5.6 (serves v1alpha1), Helm 3.19.0 and the Paperclip 2026.1214.0 image. It rebuilds the server runtime after replacing its harness placement module. It assumes a clean node. Do not reuse an existing cluster. The installer does not configure the provider firewall, TLS termination or backups.

The board initially binds to loopback. Forward port 3100 over SSH and claim the first administrator at http://localhost:3100. To allow agent callbacks set BIND_ADDRESS in .env to a **private, non-public node IPv4 address** reachable from pods, then recreate the server with docker compose up -d. Forward the board to that same private address. Do not publish 3100 to the Internet. On a public-only VDS, provision a private interface before enabling callbacks.

## Enable agents

Create the company in Paperclip, then configure the runtime namespace once.

```bash
sudo bash configure-company.sh "$COMPANY_ID"
sudo systemctl status pc-quota-volumes.service pc-driver-refresh.timer
```

Create or hire agents through Paperclip. The existing hiring permission and board approval settings still govern who can hire. On first allocation the plugin uses the saved agent ID from Paperclip, applies network policy, requests PVCs, waits for them to bind and creates the Sandbox. No host step is required per agent. A probe that needs storage must use a saved agent.

Set the quotas under selfHosted in the root-owned driver/profile.json file. personalMiB defaults to 2048. Set companyMiB to give the company's agents a shared volume at /shared/company. Set workspaceMiB to give agents executing in the same assigned Paperclip execution workspace a shared volume at /shared/team. Both shared mounts are optional and have independent quotas. A run without an assigned execution workspace cannot receive that workspace's volume.

The systemd service watches PVCs in the configured namespace and binds Retain local PVs backed by preallocated ext4 files. It only accepts the configured claim name and size conventions. The timer rotates a 24-hour driver token every eight hours. Run configure-company.sh again after a node IP change. Protect .env, driver, Docker volumes, /var/lib/pc-volumes and the K3s datastore. The worker's scoped identity can create workloads and exec in its namespace. Agent pods have no Kubernetes credential.

The base image supplies Node, sudo, git and tini. Build each required harness as a small derived image on the shared base. Import the images into K3s and register each image under its Paperclip adapter type in driver/profile.json. Use the same architecture as the node. For example, for the release's Pi adapter:

```bash
sudo docker build -t localhost/pc-pi:4 - <<'EOF'
FROM localhost/pc-agent:4
USER root
RUN npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@0.74.0
USER 1000:1000
EOF
sudo docker save localhost/pc-pi:4 | sudo k3s ctr images import -
sudo k3s ctr images label localhost/pc-pi:4 io.cri-containerd.pinned=pinned
```

The installer registers the base image for Process. Add entries for each supported harness you install. The plugin selects the image from the saved agent's adapter type. An absent or disabled adapter fails allocation. Gateway and cloud adapters keep their service protocols. Configure the provider and use the board's lifecycle retry after provisioning.

```json
{
  "selfHosted": { "restorePackages": true, "personalMiB": 2048, "maxPodAgeSec": 3600, "aptCacheMaxMiB": 128 },
  "adapters": [
    { "adapterType": "process", "runtimeImage": "localhost/pc-agent:4" },
    { "adapterType": "pi_local", "runtimeImage": "localhost/pc-pi:4", "allowFqdns": ["deb.debian.org"] }
  ]
}
```

Add exact DNS names to the adapter's allowFqdns for DNS resolution through cluster DNS and HTTPS egress. Use the top-level egressAllowFqdns for names that every supported adapter needs. Changes apply when the next sandbox is allocated. Set imagePullSecrets to pre-created namespace secrets when a private registry is needed. The provider does not forward control-plane credentials to agent pods.

Pin the active locally imported image so kubelet can reclaim unused images without losing the runtime for future pods. After changing images, wait for the old pods to finish before clearing the old image label with k3s ctr images label OLD_IMAGE io.cri-containerd.pinned-.

## Storage, security and verification

Paperclip keeps a successful agent task's compatible sandbox idle for 900 seconds. Set selfHosted.idleTimeoutSec in driver/profile.json to change the window or set it to 0 to disable reuse. The normal lease cleanup worker stops the Pod once the idle window ends and no active call holds the lease. It can resume cleanup after a server restart. The company, agent, task, workspace, adapter, configuration and credential versions must still match. Changes to the runtime profile invalidate the previous sandbox on the next acquire. Keep the root-owned access.sh current and refresh the driver role with systemctl start pc-driver-refresh.service on upgrades.

Set `selfHosted.maxPodAgeSec` to control when a Sandbox must be replaced before admitting another run. It defaults to 3600 seconds from the Kubernetes Sandbox creation timestamp. A run already admitted can complete across that age boundary. `podActivityDeadlineSec` separately gives each acquisition or resume a Kubernetes shutdown deadline, defaulting to 3600 seconds. A shorter mandatory Paperclip deadline uses a fresh allocation and remains in force. Login and ad-hoc probes use independent allocations. Rotation preserves the PVC and package archives.

When selfHosted.restorePackages is enabled, selfHosted.aptUpdateTimeoutSec defaults to 120 and selfHosted.aptRestoreTimeoutSec defaults to 600. The startup allowance includes up to 45 seconds for the personal APT volume lock. Set PAPERCLIP_K8S_RPC_TIMEOUT_MS in .env to at least the sum of the two budgets plus 120 seconds for volume binding and Pod startup. The Compose default is 900000 milliseconds. Task command timeouts apply after startup. Paperclip reports startup failures and the agent container logs identify the failed APT stage.

- The namespace uses baseline admission and restricted auditing. The Sandbox template uses hostUsers false, UID 1000, RuntimeDefault seccomp, no service account token, a writable container layer and scoped sudo. Check /proc/self/uid_map before enabling work. Stop if namespace root maps to host UID 0.
- Personal ext4 filesystems back /home/paperclip, /workspace and /opt/agent-tools. Each shared filesystem has its own cap. The files are preallocated on disk. Set sizes before first use. Never delete or recreate a volume to resize it. Retain the fstab entries. Back up while quiescent.
- With `restorePackages` and an image derived from `pc-agent:4`, use `sudo apt` or `sudo apt-get` through the image's default PATH. The wrappers serialize transactions and restoration on the personal PVC. The dpkg hook merges each Pod's additions and removals under a separate manifest lock. Archive pruning runs after startup and wrapped APT operations. It takes an APT-compatible archive lock and skips pruning while that lock is in use. Set `selfHosted.aptCacheMaxMiB` to bound the archives, with a default of 128 MiB. The effective cap is the smaller of this value and one quarter of the personal filesystem. Zero evicts all downloaded archives after use. Pruning also evicts archives older than 30 days. APT still validates archives against signed indexes and downloads missing packages. The manifest records package names. Put user tools under /opt/agent-tools/bin or ~/.local/bin.
- defaultResources.limits at the top level of driver/profile.json controls cpu, memory and ephemeral-storage. Defaults are 1, 1Gi and 1Gi. Kubelet enforces ephemeral storage through eviction. Only the ext4 volumes produce synchronous ENOSPC. The 15% node reserve is a provisioning and eviction threshold. Monitor df -h, kubectl describe node and docker system df. Docker logs rotate and kubelet collects unused images. Never prune volumes.
- The baseline policy denies ingress and permits egress only to the node's TCP 3100 callback and the administrator-configured names. Cilium resolves those names to IPs. A shared CDN IP can serve multiple domains. For provider or MCP access use a dedicated restricted endpoint. Never grant a general-purpose proxy. Agents cannot add task-scoped egress grants to this profile.
- check.mjs is a direct plugin smoke test for disposable identities. Run it beside plugin.js with a temporary kubeconfig from access.sh and the company profile as profile.json. Enable both shared volumes, then run node check.mjs COMPANY_UUID AGENT_UUID WORKSPACE_UUID SECOND_AGENT_UUID. TEST_EMPTY_VOLUME=1 exercises ENOSPC on a disposable personal quota of at most 256 MiB. TEST_APT=1 checks restoration across Pod replacements and concurrent install and removal on one clean personal volume. Enable restorePackages and allow deb.debian.org for that test. TEST_ADAPTER selects an adapter from the profile and defaults to process. Use the same quota settings as the host provisioner.
- To upgrade, drain existing APT-capable sandboxes before changing images. Rebuild and import derived images on `pc-agent:4`, update the registered image tags, install the new worker bundle and server patch, then refresh the driver role with `systemctl start pc-driver-refresh.service`. Keep the PVCs, quota sizes and fstab entries. Existing claims retain their names and package manifests. Earlier profiles with `selfHosted.image` still resolve the configured image. Retire legacy `apt-<agent UUID>` Cilium policies once equivalent registry grants are in place.
- The worker rolls back failed acquisition by workload UID. Kubernetes collects the Secret and scoped policy through their owner references, leaving objects owned elsewhere alone even if their names match. Paperclip's creation journal can discover the workload and retry cleanup if the worker loses the reply or rollback fails. The Sandbox controller also removes expired self-hosted allocations.
