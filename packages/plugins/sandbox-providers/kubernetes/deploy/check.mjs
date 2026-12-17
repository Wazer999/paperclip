import plugin from "./plugin.js";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const [companyId, primary, team, peer] = process.argv.slice(2);
const config = {
  kubeconfig: readFileSync("paperclip-" + companyId + ".config", "utf8"),
  egressMode: "cilium",
  selfHosted: { image: "localhost/pc-agent:1", agents: {
    [primary]: { team, company: true },
    ...(peer ? { [peer]: { team, company: true } } : {}),
  } },
};
const driver = plugin.definition;
const marker = randomUUID();
for (const stage of peer ? ["write", "peer", "read"] : ["write", "read"]) {
  const agentId = stage === "peer" ? peer : primary;
  const fresh = stage === "write";
  const params = { companyId, agentId, config, runId: randomUUID() };
  const lease = await driver.onEnvironmentAcquireLease(params);
  console.log("Acquired", lease.providerLeaseId);
  try {
    const script = `
      set -eu
      id
      cat /proc/self/uid_map
      test "$(id -u)" = 1000
      test "$(awk 'NR==1 {print $2}' /proc/self/uid_map)" -gt 0
      sudo -n id
      test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token
      test ! -S /var/run/docker.sock
      test ! -S /run/containerd/containerd.sock
      if [ "${stage}" = peer ]; then
        for d in "$HOME" /workspace /opt/agent-tools; do test ! -e "$d/.${marker}"; done
        for d in /shared/team /shared/company; do grep -q ${marker} "$d/.${marker}"; done
      else
      for d in "$HOME" /workspace /opt/agent-tools /shared/team /shared/company; do
        ${fresh ? 'echo ' + marker + ' > "$d/.' + marker + '"' : 'grep -q ' + marker + ' "$d/.' + marker + '"; rm "$d/.' + marker + '"'}
      done
      fi
      if [ "${fresh && process.env.TEST_EMPTY_VOLUME === "1"}" = true ]; then
        test "$(df -Pm /workspace | awk 'NR==2 { print $2 }')" -le 256
        trap 'rm -f /workspace/.${marker}.fill' EXIT
        if dd if=/dev/zero of=/workspace/.${marker}.fill bs=1M count=260 2>/tmp/dd.log; then exit 1; fi
        grep 'No space left on device' /tmp/dd.log
        grep -q ${marker} /workspace/.${marker}
      fi
      if timeout 3 bash -c 'exec 3<>/dev/tcp/10.43.0.1/443'; then exit 1; fi
      if [ "${fresh && process.env.TEST_APT === "1"}" = true ]; then
        sudo -n apt-get -o Acquire::Retries=0 -o Acquire::https::Timeout=10 update --error-on=any
        sudo -n apt-get install -y hello
        hello
        sudo -n apt-get remove -y hello
      fi
      echo verified
    `;
    const result = await driver.onEnvironmentExecute({
      ...params, lease, command: "sh", args: ["-c", script], timeoutMs: 90000,
    });
    console.log(result.exitCode, result.stdout, result.stderr);
    if (result.exitCode !== 0 || !result.stdout.includes("verified")) throw Error("Sandbox check failed");
  } finally {
    await driver.onEnvironmentReleaseLease({ ...params, ...lease, leaseMetadata: lease.metadata });
  }
}
