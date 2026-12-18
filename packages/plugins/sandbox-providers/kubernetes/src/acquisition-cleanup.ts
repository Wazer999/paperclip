import { createHash } from "node:crypto";
import type { PluginEnvironmentCreationCleanup } from "@paperclipai/plugin-sdk";
import type { KubeClients } from "./kube-client.js";
import { destroyLeaseResources, isKubeNotFoundError } from "./lease-lifecycle.js";
import { deleteScopedNetworkEgressPolicy } from "./scoped-network-egress.js";
import type { KubernetesProviderConfig } from "./types.js";

type CreationScope = { companyId: string; environmentId: string; runId: string; attemptId: string };
type Location = { namespace: string; backend: KubernetesProviderConfig["backend"]; egressMode: KubernetesProviderConfig["egressMode"] };

export function creationName(attemptId: string): string {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(attemptId)) {
    throw new Error("Invalid Kubernetes creation operation ID");
  }
  return `pc-${attemptId}`;
}

export function creationLabels(scope: CreationScope): Record<string, string> {
  return {
    "paperclip-company-id": scope.companyId,
    "paperclip-environment-id": scope.environmentId,
    "paperclip-run-id": scope.runId,
    "paperclip-create-attempt": scope.attemptId,
  };
}

export async function inspectCreation(
  clients: KubeClients, location: Location, scope: CreationScope, previous?: PluginEnvironmentCreationCleanup,
): Promise<PluginEnvironmentCreationCleanup> {
  const { namespace, backend, egressMode } = location;
  const name = creationName(scope.attemptId);
  const labels = creationLabels(scope);
  const accountFingerprint = createHash("sha256").update(JSON.stringify([namespace, backend, egressMode])).digest("hex");
  if (previous && (previous.accountFingerprint !== accountFingerprint || previous.providerLeaseId !== name)) {
    throw new Error("Kubernetes creation location changed");
  }
  type Workload = { metadata?: { uid?: string; labels?: Record<string, string> } };
  let workload: Workload | undefined;
  try {
    workload = (backend === "sandbox-cr"
      ? await clients.custom.getNamespacedCustomObject({
          group: "agents.x-k8s.io", version: "v1alpha1", namespace, plural: "sandboxes", name,
        })
      : await clients.batch.readNamespacedJobStatus({ namespace, name })) as Workload;
  } catch (error) {
    if (!isKubeNotFoundError(error)) throw error;
  }
  const observedProviderLeaseId = workload?.metadata?.uid ?? previous?.observedProviderLeaseId;
  if (workload && (!workload.metadata?.uid ||
      Object.entries(labels).some(([key, value]) => workload.metadata?.labels?.[key] !== value) ||
      (previous?.observedProviderLeaseId && previous.observedProviderLeaseId !== workload.metadata.uid))) {
    throw new Error("Kubernetes workload creation ownership does not match");
  }
  return { ...scope, labels, accountFingerprint, providerLeaseId: name, observedProviderLeaseId };
}

export async function rollbackAcquisition(
  clients: KubeClients, location: Location, name: string, scopedPolicy: boolean, uid?: string,
): Promise<void> {
  const { namespace, backend, egressMode } = location;
  // Foreground deletion keeps the owner present until its Pods have gone.
  // Keep the scoped policy in place if terminating the workload failed.
  await destroyLeaseResources(clients, { namespace, backend, name, uid, podName: null, secretName: `${name}-env` });
  if (scopedPolicy) await deleteScopedNetworkEgressPolicy(clients, namespace, egressMode, `${name}-egress`);
}
