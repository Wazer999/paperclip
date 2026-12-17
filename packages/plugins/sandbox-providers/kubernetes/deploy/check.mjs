import plugin from "./plugin.js";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const [companyId, primary, workspace, peer] = process.argv.slice(2);
const config = {
  ...JSON.parse(readFileSync("profile.json", "utf8")),
  kubeconfig: readFileSync("paperclip-" + companyId + ".config", "utf8"),
  egressMode: "cilium",
};
const driver = plugin.definition;
const marker = randomUUID();
const testApt = process.env.TEST_APT === "1";
const stages = peer ? ["write", "peer", "read"] : ["write", "read"];
if (testApt) stages.push("removed");
for (const stage of stages) {
  const agentId = stage === "peer" ? peer : primary;
  const fresh = stage === "write";
  const params = {
    companyId, agentId, executionWorkspaceId: workspace, config,
    adapterType: process.env.TEST_ADAPTER ?? "process", runId: randomUUID(),
  };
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
      elif [ "${stage}" != removed ]; then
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
      if [ "${fresh && testApt}" = true ]; then
        sudo -n apt-get -o Acquire::Retries=0 -o Acquire::https::Timeout=10 update --error-on=any
        sudo -n apt-get install -y hello
        hello
      elif [ "${stage === "read" && testApt}" = true ]; then
        hello
        sudo -n apt-get remove -y hello
      elif [ "${stage}" = removed ]; then
        ! command -v hello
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
