import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { KubeClients } from "./kube-client.js";

export const selfHostedSchema = z.strictObject({
  image: z.string().min(1).optional(),
  restorePackages: z.boolean().default(false),
  idleTimeoutSec: z.number().int().min(0).max(3600).default(900),
  maxPodAgeSec: z.number().int().min(1).max(604800).default(3600),
  aptUpdateTimeoutSec: z.number().int().min(1).max(600).default(120),
  aptRestoreTimeoutSec: z.number().int().min(1).max(1800).default(600),
  aptCacheMaxMiB: z.number().int().min(0).max(99999).default(128),
  personalMiB: z.number().int().min(64).max(99999).default(2048),
  companyMiB: z.number().int().min(64).max(99999).optional(),
  workspaceMiB: z.number().int().min(64).max(99999).optional(),
});

type SelfHostedProfile = z.input<typeof selfHostedSchema>;
const idFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fqdnFormat = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function selfHostedEgressFqdns(hosts: string[]): string[] {
  const domains = [...new Set(hosts.map((host) => host.trim().toLowerCase()))];
  if (domains.some((domain) => !fqdnFormat.test(domain))) {
    throw new Error("Self-hosted egress requires exact DNS names");
  }
  return domains;
}

export const PACKAGE_RESTORE_EXIT_CODE = 78;
export const PACKAGE_RESTORE_READY_FILE = "/run/paperclip-apt/manual";

export function resolveStorage(profile: SelfHostedProfile, agentId?: string, workspaceId?: string | null) {
  if (!agentId || !idFormat.test(agentId)) {
    throw new Error("Self-hosted sandbox requires a saved agent ID");
  }
  if (workspaceId && !idFormat.test(workspaceId)) {
    throw new Error("Invalid self-hosted execution workspace ID");
  }
  const claims = [{ name: "pc-" + agentId, sizeMiB: profile.personalMiB ?? 2048 }];
  const volumes = [{ name: "personal", persistentVolumeClaim: { claimName: claims[0]!.name } }];
  const mounts: { name: string; mountPath: string; subPath?: string }[] = [
    { name: "personal", mountPath: "/home/paperclip", subPath: "home" },
    { name: "personal", mountPath: "/workspace", subPath: "workspace" },
    { name: "personal", mountPath: "/opt/agent-tools", subPath: "tools" },
  ];
  if (profile.restorePackages) {
    mounts.push({ name: "personal", mountPath: "/var/lib/paperclip-packages", subPath: "packages" });
  }
  for (const [name, claimName, sizeMiB] of [
    ["team", workspaceId && "pc-workspace-" + workspaceId, profile.workspaceMiB],
    ["company", "pc-company", profile.companyMiB],
  ] as const) {
    if (!claimName || !sizeMiB) continue;
    claims.push({ name: claimName, sizeMiB });
    volumes.push({ name, persistentVolumeClaim: { claimName } });
    mounts.push({ name, mountPath: "/shared/" + name });
  }
  return { volumes, mounts, claims };
}

function statusCode(error: unknown) {
  const err = error as { code?: number; statusCode?: number; response?: { statusCode?: number } } | null;
  return err?.code ?? err?.statusCode ?? err?.response?.statusCode;
}

async function ensureExists(read: () => Promise<unknown>, create: () => Promise<unknown>) {
  try {
    await read();
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
    try {
      await create();
    } catch (conflict) {
      if (statusCode(conflict) !== 409) throw conflict;
    }
  }
}

export async function provisionSelfHostedStorage(
  clients: KubeClients,
  namespace: string,
  companyId: string,
  storage: ReturnType<typeof resolveStorage>,
  deadline: number,
): Promise<void> {
  const ns = await clients.core.readNamespace({ name: namespace });
  if (ns.metadata?.labels?.["paperclip.io/company-id"] !== companyId ||
      ns.metadata.labels["paperclip.io/runtime"] !== "userns") {
    throw new Error("Missing self-hosted namespace for this company");
  }
  await ensureExists(
    () => clients.networking.readNamespacedNetworkPolicy({ namespace, name: "deny-all" }),
    () => clients.networking.createNamespacedNetworkPolicy({ namespace, body: {
      metadata: { name: "deny-all" },
      spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
    } }),
  );
  const name = "paperclip-agent-boundary";
  const cilium = { group: "cilium.io", version: "v2", plural: "ciliumnetworkpolicies", namespace };
  await ensureExists(
    () => clients.custom.getNamespacedCustomObject({ ...cilium, name }),
    () => clients.custom.createNamespacedCustomObject({ ...cilium, body: {
      apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name },
      spec: {
        endpointSelector: { matchLabels: { "paperclip.io/role": "agent" } },
        ingressDeny: [{ fromEntities: ["all"] }],
        egress: [{ toEntities: ["host"], toPorts: [{ ports: [{ port: "3100", protocol: "TCP" }] }] }],
      },
    } }),
  );

  const readClaim = (name: string) => clients.core.readNamespacedPersistentVolumeClaim({ namespace, name });
  for (const { name, sizeMiB } of storage.claims) {
    await ensureExists(
      () => readClaim(name),
      () => clients.core.createNamespacedPersistentVolumeClaim({ namespace, body: {
        metadata: { name, labels: { "paperclip.io/storage": "local-quota" } },
        spec: {
          storageClassName: "",
          accessModes: ["ReadWriteOnce"],
          resources: { requests: { storage: `${sizeMiB}Mi` } },
        },
      } }),
    );
  }
  const matchesSize = (capacity: string | undefined, sizeMiB: number) =>
    capacity === `${sizeMiB}Mi` || (sizeMiB % 1024 === 0 && capacity === `${sizeMiB / 1024}Gi`);
  const pending = new Map(storage.claims.map(({ name, sizeMiB }) => [name, sizeMiB]));
  while (pending.size) {
    for (const [name, sizeMiB] of pending) {
      const claim = await readClaim(name);
      const capacity = claim.spec?.resources?.requests?.storage;
      if (claim.spec?.storageClassName !== "" || !matchesSize(capacity, sizeMiB) ||
          (claim.status?.phase === "Bound" && !matchesSize(claim.status.capacity?.storage, sizeMiB))) {
        throw new Error(`Claim ${name} has a different storage class or quota. Existing volumes are retained.`);
      }
      if (claim.status?.phase === "Bound") pending.delete(name);
    }
    if (!pending.size) break;
    if (Date.now() >= deadline) {
      throw new Error(`Quota-backed Kubernetes volumes could not be bound: ${Array.from(pending.keys()).join(", ")}`);
    }
    await delay(Math.min(500, Math.max(0, deadline - Date.now())));
  }
}
