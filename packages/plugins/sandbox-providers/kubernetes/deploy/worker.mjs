import { readFileSync } from "node:fs";
import { runWorker } from "@paperclipai/plugin-sdk";
import plugin from "../src/plugin.js";

// The forced Kubernetes bootstrap only supplies the standard provider fields.
// Keep quota policy and the Kubernetes credential outside editable board config.
const definition = { ...plugin.definition };
for (const [name, hook] of Object.entries(plugin.definition)) {
  if (!name.startsWith("onEnvironment") || typeof hook !== "function") continue;
  definition[name] = (params, ...rest) => {
    const profile = JSON.parse(readFileSync("/run/pc-driver/profile.json", "utf8"));
    const config = {
      backend: "sandbox-cr",
      egressMode: "cilium",
      selfHosted: profile.selfHosted,
      defaultResources: profile.defaultResources,
      podActivityDeadlineSec: profile.podActivityDeadlineSec,
      adapters: profile.adapters,
      egressAllowFqdns: profile.egressAllowFqdns,
      imagePullSecrets: profile.imagePullSecrets,
      timeoutMs: params.config?.timeoutMs,
      inCluster: name === "onEnvironmentValidateConfig",
    };
    if (!config.selfHosted) throw new Error("Missing self-hosted runtime profile");
    if (!config.inCluster) {
      config.kubeconfig = readFileSync("/run/pc-driver/kubeconfig", "utf8");
    }
    return hook({ ...params, config }, ...rest);
  };
}
const worker = { definition };
export default worker;
runWorker(worker, import.meta.url);
