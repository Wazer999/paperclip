import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the kube-client module so the plugin handlers run against injected
// fake API clients instead of a real cluster. h.clients is swapped per test.
const h = vi.hoisted(() => ({ clients: {} as Record<string, unknown> }));

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => h.clients),
}));

import plugin from "../../src/plugin.js";
import { renewSandboxCrDeadline } from "../../src/sandbox-cr-orchestrator.js";
import { rollbackAcquisition } from "../../src/acquisition-cleanup.js";
import type { KubeClients } from "../../src/kube-client.js";

const CONFIG = { inCluster: true, backend: "sandbox-cr" };

function leaseMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    namespace: "paperclip-acme",
    jobName: "pc-abc",
    podName: "pc-abc-pod",
    secretName: "pc-abc-env",
    phase: "Pending",
    backend: "sandbox-cr",
    ...overrides,
  };
}

function notFound(): Error {
  return Object.assign(new Error("not found"), { code: 404 });
}

function readySandboxCr(podName: string): Record<string, unknown> {
  return {
    metadata: { uid: "uid-1", creationTimestamp: new Date().toISOString() },
    status: {
      conditions: [{ type: "Ready", status: "True" }],
      podName,
    },
  };
}

beforeEach(() => {
  h.clients = {};
});

describe("self-hosted leases", () => {
  const companyId = "00000000-0000-4000-8000-000000000001";
  // The trusted server adds this context to the SDK lease RPC payload.
  const runLeaseContext = { issueId: "issue-1", leaseContextFingerprint: "config-1" };
  const adapterConfig = {
    ...CONFIG, egressMode: "cilium",
    selfHosted: { image: "localhost/old:1", restorePackages: true, aptCacheMaxMiB: 16 },
    adapters: [
      { adapterType: "pi_local", runtimeImage: "localhost/pi:2", allowFqdns: ["deb.debian.org"] },
      { adapterType: "codex_local", runtimeImage: "localhost/codex:2", allowFqdns: ["api.openai.com"] },
      { adapterType: "claude_local", runtimeImage: "localhost/claude:2", enabled: false },
    ],
  };
  const acquire = plugin.definition.onEnvironmentAcquireLease!;

  it("rolls back a Job using its claimed UID and leaves dependents to Kubernetes", async () => {
    const deleteJob = vi.fn().mockRejectedValue(notFound());
    const deleteSecret = vi.fn().mockRejectedValue(notFound());
    const deletePolicy = vi.fn().mockRejectedValue(notFound());
    const clients = { batch: { deleteNamespacedJob: deleteJob }, core: { deleteNamespacedSecret: deleteSecret },
      networking: { deleteNamespacedNetworkPolicy: deletePolicy } } as unknown as KubeClients;
    await rollbackAcquisition(clients, { namespace: "tenant", backend: "job" }, "pc-job", "uid-1");
    expect(deleteJob).toHaveBeenCalledWith({ name: "pc-job", namespace: "tenant", propagationPolicy: "Foreground",
      body: { preconditions: { uid: "uid-1" }, propagationPolicy: "Foreground" } });
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(deletePolicy).not.toHaveBeenCalled();
  });

  it("uses the immutable creation timestamp to stop admitting runs without shortening the active deadline", async () => {
    const start = Date.parse("2026-12-18T12:00:00Z");
    const cr = { metadata: { creationTimestamp: new Date(start).toISOString(), resourceVersion: "7" },
      spec: { shutdownTime: new Date(start + 60_000).toISOString() } };
    const replace = vi.fn(async ({ body }) => { cr.spec.shutdownTime = body.spec.shutdownTime; });
    const clients = { custom: { getNamespacedCustomObject: vi.fn(async () => cr),
      replaceNamespacedCustomObject: replace } } as unknown as KubeClients;
    vi.useFakeTimers();
    try {
      for (const seconds of [30, 60, 90]) {
        vi.setSystemTime(start + seconds * 1000);
        const renewed = await renewSandboxCrDeadline(clients, "tenant", "pc-age", 60_000, 100_000);
        expect(renewed).toBe(new Date(start + (seconds + 60) * 1000).toISOString());
      }
      vi.setSystemTime(start + 101_000);
      expect(await renewSandboxCrDeadline(clients, "tenant", "pc-age", 60_000, 100_000)).toBeNull();
      expect(await renewSandboxCrDeadline(clients, "tenant", "pc-age", 60_000, 100_000, true)).toBe(cr.spec.shutdownTime);
      expect(cr.spec.shutdownTime).toBe(new Date(start + 150_000).toISOString());
      expect(replace).toHaveBeenCalledTimes(3);
      expect(replace.mock.calls[2]?.[0].body.metadata.resourceVersion).toBe("7");
    } finally { vi.useRealTimers(); }
  });

  it.each(["policy", "secret", "readiness", "APT", "Pod lookup", "rollback"])(
    "rolls back the owned allocation after %s fails", async (stage) => {
      const error = ["policy", "secret", "rollback"].includes(stage)
        ? Object.assign(new Error(`${stage} already exists`), { code: 409 })
        : new Error(`${stage} failed`);
      const create = vi.fn(async ({ plural }: { plural: string; body: { metadata: { name: string; labels: Record<string, string> } } }) => {
        if (plural === "ciliumnetworkpolicies" && stage === "policy") throw error;
        return { metadata: { uid: "created-uid" } };
      });
      const remove = vi.fn().mockRejectedValue(notFound());
      const removeSecret = vi.fn().mockRejectedValue(notFound());
      if (stage === "rollback") remove.mockRejectedValueOnce(new Error("Kubernetes API unavailable"));
      const secret = vi.fn(async () => { if (stage === "secret" || stage === "rollback") throw error; });
      const ready = readySandboxCr("agent-pod");
      const readCr = vi.fn().mockResolvedValue(ready).mockResolvedValueOnce({});
      if (stage === "readiness") readCr.mockRejectedValueOnce(error);
      if (stage === "Pod lookup") readCr.mockResolvedValueOnce(ready).mockRejectedValueOnce(error);
      if (stage === "APT") readCr.mockResolvedValueOnce({
        ...ready, metadata: { labels: { "paperclip.io/restore-packages": "true" } },
      });
      h.clients = {
        custom: { createNamespacedCustomObject: create, deleteNamespacedCustomObject: remove,
          getNamespacedCustomObject: readCr },
        core: { createNamespacedSecret: secret, deleteNamespacedSecret: removeSecret,
          readNamespace: vi.fn().mockResolvedValue({
            metadata: { labels: { "paperclip.io/company-id": companyId, "paperclip.io/runtime": "userns" } },
          }),
          readNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({
            spec: { storageClassName: "", resources: { requests: { storage: "2Gi" } } },
            status: { phase: "Bound", capacity: { storage: "2Gi" } },
          }),
          readNamespacedPod: vi.fn().mockResolvedValue({ status: { containerStatuses: [
            { name: "agent", ready: false, state: { terminated: { exitCode: 78 } } },
          ] } }),
        },
        networking: { readNamespacedNetworkPolicy: vi.fn() },
      };
      const params = {
        driverKey: "kubernetes", companyId, environmentId: "env-1", runId: "run-1", config: adapterConfig,
        creationOperationId: "00000000-0000-4000-8000-000000000003",
        agentId: "00000000-0000-4000-8000-000000000002", adapterType: "pi_local",
      };
      if (stage === "rollback") {
        await expect(acquire(params)).rejects.toMatchObject({ cause: error });
        const workload = create.mock.calls[0]![0].body;
        const providerLeaseId = workload.metadata.name;
        const inspect = plugin.definition.onEnvironmentInspectLease!;
        readCr.mockResolvedValueOnce({ metadata: { uid: "created-uid", labels: { ...workload.metadata.labels, "paperclip-company-id": "foreign" } } });
        const inspection = { ...params, providerLeaseId, creationOperation: { id: params.creationOperationId, runId: params.runId } };
        await expect(inspect(inspection)).rejects.toThrow("ownership does not match");
        readCr.mockResolvedValueOnce({ metadata: { uid: "created-uid", labels: workload.metadata.labels } });
        const observation = await inspect(inspection);
        const destroy = plugin.definition.onEnvironmentDestroyLease!;
        readCr.mockRejectedValue(notFound());
        vi.mocked(h.clients.core as { readNamespacedPod: ReturnType<typeof vi.fn> }).readNamespacedPod.mockRejectedValue(notFound());
        const failed = { ...params, providerLeaseId, leaseMetadata: { failedCreateCleanup: observation.creationCleanup } };
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(destroy(failed)).resolves.toEqual({ providerLeaseId, state: "destroyed" });
        }
        expect(remove).toHaveBeenCalledTimes(3);
        const absent = await inspect(inspection);
        await expect(destroy({ ...failed, leaseMetadata: { failedCreateCleanup: absent.creationCleanup } }))
          .resolves.toEqual({ providerLeaseId, state: "destroyed" });
        expect(remove).toHaveBeenCalledTimes(3);
        readCr.mockResolvedValue(ready);
      } else if (stage === "APT") await expect(acquire(params)).rejects.toThrow("APT package restoration failed");
      else await expect(acquire(params)).rejects.toBe(error);
      const name = create.mock.calls[0]?.[0].body.metadata.name;
      expect(remove).toHaveBeenCalledWith(expect.objectContaining({
        name, plural: "sandboxes", body: { preconditions: { uid: "created-uid" }, propagationPolicy: "Foreground" },
      }));
      expect(remove.mock.calls.every(([request]) => request.plural === "sandboxes")).toBe(true);
      expect(removeSecret).not.toHaveBeenCalled();
      const metadata = expect.objectContaining({ ownerReferences: [expect.objectContaining({ name, uid: "created-uid" })] });
      expect(create).toHaveBeenCalledWith(expect.objectContaining({
        plural: "ciliumnetworkpolicies", body: expect.objectContaining({ metadata }),
      }));
      if (stage !== "policy") expect(secret).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.objectContaining({ metadata }),
      }));
      create.mockResolvedValue({ metadata: { uid: "new-uid" } });
      secret.mockResolvedValue(undefined);
      await expect(acquire({ ...params, creationOperationId: "00000000-0000-4000-8000-000000000004" }))
        .resolves.toMatchObject({ providerLeaseId: expect.any(String) });
    },
  );

  it("validates a curated registry without requiring the built-in default adapter", async () => {
    const validate = plugin.definition.onEnvironmentValidateConfig!;
    const params = { driverKey: "kubernetes", companyId, environmentId: "env-1" };
    await expect(validate({ ...params, config: adapterConfig })).resolves.toMatchObject({ ok: true });
    await expect(validate({
      ...params, config: { ...adapterConfig, selfHosted: { ...adapterConfig.selfHosted, aptCacheMaxMiB: -1 } },
    })).resolves.toMatchObject({ ok: false });
    await expect(validate({
      ...params, config: { ...adapterConfig, egressAllowFqdns: ["*.example.org"] },
    })).resolves.toMatchObject({ ok: false, errors: ["Self-hosted egress requires exact DNS names"] });
  });

  it("uses the registered image and administrator egress independently for concurrent agents", async () => {
    const createCustom = vi.fn().mockResolvedValue({ metadata: { uid: "sandbox-uid" } });
    const createSecret = vi.fn();
    h.clients = {
      custom: {
        createNamespacedCustomObject: createCustom,
        getNamespacedCustomObject: vi.fn().mockResolvedValue({
          ...readySandboxCr("agent-pod"),
          spec: { shutdownTime: new Date(Date.now() + 60_000).toISOString() },
        }),
        replaceNamespacedCustomObject: vi.fn(),
      },
      core: {
        readNamespacedPod: vi.fn().mockResolvedValue({ status: { phase: "Running" } }),
        readNamespace: vi.fn().mockResolvedValue({
          metadata: { labels: { "paperclip.io/company-id": companyId, "paperclip.io/runtime": "userns" } },
        }),
        createNamespacedSecret: createSecret,
        readNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({
          spec: { storageClassName: "", resources: { requests: { storage: "2Gi" } } },
          status: { phase: "Bound", capacity: { storage: "2Gi" } },
        }),
      },
      networking: { readNamespacedNetworkPolicy: vi.fn() },
    };
    const entries = adapterConfig.adapters.slice(0, 2);
    const leases = await Promise.all(entries.map(({ adapterType }, i) => acquire({
      driverKey: "kubernetes", companyId, environmentId: "env-1", runId: `run-${i}`,
      ...runLeaseContext,
      agentId: `00000000-0000-4000-8000-00000000000${i + 2}`,
      adapterType, config: adapterConfig,
    })));

    for (const [i, lease] of leases.entries()) {
      const { runtimeImage, allowFqdns } = entries[i]!;
      const claimIndex = createCustom.mock.calls.findIndex(([call]) => call.body.metadata.name === lease.providerLeaseId);
      const policyIndex = createCustom.mock.calls.findIndex(([call]) => call.body.metadata.name === `${lease.providerLeaseId}-egress`);
      expect(createCustom.mock.calls[claimIndex]?.[0].body).toMatchObject({
        spec: { podTemplate: { spec: { hostUsers: false, automountServiceAccountToken: false, containers: [{
          image: runtimeImage, readinessProbe: expect.anything(),
          volumeMounts: expect.arrayContaining([{ name: "personal", mountPath: "/var/lib/paperclip-packages", subPath: "packages" }]),
        }] } } },
      });
      expect(createCustom.mock.calls[claimIndex]?.[0].body.spec.podTemplate.spec.containers[0].command.at(-1))
        .toContain("restore 120 600 16");
      const dns = allowFqdns!.map((matchName) => ({ matchName }));
      expect(createCustom.mock.calls[policyIndex]?.[0].body).toMatchObject({
        spec: {
          endpointSelector: { matchLabels: { "paperclip.io/sandbox-name": lease.providerLeaseId } },
          egress: [{ toPorts: [{ rules: { dns } }] }, { toFQDNs: dns }],
        },
      });
      const secretIndex = createSecret.mock.calls.findIndex(([call]) => call.body.metadata.name === `${lease.providerLeaseId}-env`);
      expect(createCustom.mock.invocationCallOrder[policyIndex]).toBeLessThan(createSecret.mock.invocationCallOrder[secretIndex]!);
    }
    const lease = leases[0]!;
    const resume = plugin.definition.onEnvironmentResumeLease!;
    const params = {
      driverKey: "kubernetes", companyId, environmentId: "env-1",
      ...runLeaseContext, config: adapterConfig,
      providerLeaseId: lease.providerLeaseId!, leaseMetadata: lease.metadata,
    };
    expect(lease.metadata?.providerWarmIdleTimeoutMs).toBe(900_000);
    await expect(resume(params)).resolves.toMatchObject({ providerLeaseId: lease.providerLeaseId });
    for (const change of [
      { leaseContextFingerprint: "rotated-secret" },
      { leaseContextFingerprint: undefined },
      { companyId: "00000000-0000-4000-8000-000000000004" },
      { issueId: "another-issue" },
      { config: { ...adapterConfig, egressAllowFqdns: ["example.net"] } },
      { config: { ...adapterConfig, adapters: adapterConfig.adapters.map(entry => ({ ...entry, runtimeImage: entry.runtimeImage + "-new" })) } },
      { config: { ...adapterConfig, selfHosted: { ...adapterConfig.selfHosted, companyMiB: 512 } } },
      { config: { ...adapterConfig, selfHosted: { ...adapterConfig.selfHosted, idleTimeoutSec: 0 } } },
    ]) {
      await expect(resume({ ...params, ...change })).resolves.toMatchObject({
        providerLeaseId: null,
        metadata: { expired: true, reason: "Kubernetes sandbox compatibility changed" },
      });
    }
  });

  it("rejects unlisted or disabled adapters and task-supplied egress before provisioning", async () => {
    const base = {
      driverKey: "kubernetes", companyId, environmentId: "env-1", runId: "run-1", config: adapterConfig,
      agentId: "00000000-0000-4000-8000-000000000002",
    };
    for (const adapterType of ["claude_local", "process"]) {
      await expect(acquire({ ...base, adapterType })).rejects.toThrow("not enabled");
    }
    await expect(acquire({
      ...base, adapterType: "pi_local",
      executionWorkspaceSettings: { networkEgress: { allowFqdns: ["example.org"] } },
    })).rejects.toThrow("cluster administrator only");
  });

  it("rejects an acquire RPC budget shorter than the package startup budget", async () => {
    await expect(acquire({
      driverKey: "kubernetes", companyId, environmentId: "env-1", runId: "run-1",
      agentId: "00000000-0000-4000-8000-000000000002", adapterType: "pi_local",
      config: { ...adapterConfig, timeoutMs: 120_000 },
    })).rejects.toThrow("Kubernetes RPC timeout must be at least 840000ms");
  });

  it("exports the mounted workspace for native transfers before workspace realization", async () => {
    const agentId = "00000000-0000-4000-8000-000000000001";
    const createClaim = vi.fn();
    const createPolicy = vi.fn();
    const createCustom = vi.fn().mockResolvedValue({ metadata: { uid: "sandbox-uid" } });
    h.clients = {
      custom: {
        createNamespacedCustomObject: createCustom,
        getNamespacedCustomObject: vi.fn().mockRejectedValueOnce(notFound()).mockResolvedValue(readySandboxCr("agent-pod")),
      },
      core: {
        readNamespace: vi.fn().mockResolvedValue({
          metadata: { labels: { "paperclip.io/company-id": "acme", "paperclip.io/runtime": "userns" } },
        }),
        createNamespacedSecret: vi.fn(),
        createNamespacedPersistentVolumeClaim: createClaim,
        readNamespacedPersistentVolumeClaim: vi.fn().mockRejectedValueOnce(notFound()).mockResolvedValue({
          spec: { storageClassName: "", resources: { requests: { storage: "2Gi" } } },
          status: { phase: "Bound", capacity: { storage: "2Gi" } },
        }),
      },
      networking: {
        readNamespacedNetworkPolicy: vi.fn().mockRejectedValue(notFound()),
        createNamespacedNetworkPolicy: createPolicy,
      },
    };
    const lease = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "kubernetes", companyId: "acme", environmentId: "env-1", runId: "run-1", agentId,
      adapterType: "process",
      requestedExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      config: {
        ...CONFIG, egressMode: "cilium",
        selfHosted: { image: "localhost/agent:1" },
      },
    });
    expect(lease.metadata).toMatchObject({ remoteCwd: "/workspace", nativeFileSyncUnsupported: false });
    expect(createClaim).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({ metadata: { name: "pc-" + agentId, labels: { "paperclip.io/storage": "local-quota" } } }),
    }));
    expect(createPolicy.mock.invocationCallOrder[0]).toBeLessThan(createClaim.mock.invocationCallOrder[0]!);
    expect(createClaim.mock.invocationCallOrder[0]).toBeLessThan(createCustom.mock.invocationCallOrder[1]!);
    expect(createCustom).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({ spec: expect.objectContaining({
        shutdownTime: lease.expiresAt, shutdownPolicy: "Delete",
      }) }),
    }));
  });
});

describe("onEnvironmentResumeLease", () => {
  it("is implemented (Daytona feature parity)", () => {
    expect(plugin.definition.onEnvironmentResumeLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentDestroyLease).toBeTypeOf("function");
  });

  it("returns a valid lease handle for a live sandbox-cr lease", async () => {
    h.clients = {
      custom: {
        getNamespacedCustomObject: vi.fn().mockResolvedValue(readySandboxCr("pc-abc-pod")),
      },
      core: {
        readNamespacedPod: vi.fn().mockResolvedValue({
          metadata: {},
          status: { phase: "Running" },
        }),
      },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(lease.providerLeaseId).toBe("pc-abc");
    expect(lease.metadata).toEqual(
      expect.objectContaining({
        namespace: "paperclip-acme",
        jobName: "pc-abc",
        podName: "pc-abc-pod",
        secretName: "pc-abc-env",
        phase: "Running",
        backend: "sandbox-cr",
        resumedLease: true,
        // sandbox-cr has a pod-exec channel, so native file sync stays enabled.
        nativeFileSyncUnsupported: false,
      }),
    );
  });

  it("flags a resumed job-backend lease as native-sync-unsupported so the server keeps the base64 fallback", async () => {
    h.clients = {
      batch: {
        readNamespacedJobStatus: vi.fn().mockResolvedValue({ status: { active: 1 } }),
      },
      core: {
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [{ metadata: { name: "pc-job-pod" }, status: { phase: "Running" } }],
        }),
      },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: { inCluster: true, backend: "job" },
      providerLeaseId: "pc-job",
      leaseMetadata: leaseMetadata({ jobName: "pc-job", backend: "job", podName: "pc-job-pod" }),
    });

    expect(lease.providerLeaseId).toBe("pc-job");
    expect(lease.metadata).toEqual(
      expect.objectContaining({
        backend: "job",
        // The job backend has no exec channel; its native sync hook rejects, so
        // the lease must fall back to the byte-identical base64 transport.
        nativeFileSyncUnsupported: true,
      }),
    );
  });

  it("returns providerLeaseId null (expired) when the Sandbox CR is gone, so the caller falls back to acquireLease", async () => {
    h.clients = {
      custom: { getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()) },
      core: { readNamespacedPod: vi.fn() },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(lease.providerLeaseId).toBeNull();
    expect(lease.metadata?.expired).toBe(true);
    expect(lease.metadata?.reason).toMatch(/no longer exists/);
  });

  it("returns providerLeaseId null when the backing pod is gone", async () => {
    h.clients = {
      custom: {
        getNamespacedCustomObject: vi.fn().mockResolvedValue(readySandboxCr("pc-abc-pod")),
      },
      core: { readNamespacedPod: vi.fn().mockRejectedValue(notFound()) },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(lease.providerLeaseId).toBeNull();
    expect(lease.metadata?.expired).toBe(true);
  });
});

describe("onEnvironmentDestroyLease", () => {
  it("confirms a cancelled self-hosted workload is gone before returning a receipt", async () => {
    const readCr = vi.fn().mockRejectedValue(notFound());
    const readPod = vi.fn().mockRejectedValue(notFound());
    h.clients = {
      custom: { deleteNamespacedCustomObject: vi.fn(), getNamespacedCustomObject: readCr },
      core: { deleteNamespacedPod: vi.fn(), deleteNamespacedSecret: vi.fn(), readNamespacedPod: readPod },
    };

    await expect(plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "kubernetes", companyId: "acme", environmentId: "env-1",
      config: { ...CONFIG, egressMode: "cilium", selfHosted: { image: "localhost/agent:3" } },
      providerLeaseId: "pc-abc", leaseMetadata: leaseMetadata(), cancelActiveWork: true,
    })).resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
    expect(readCr).toHaveBeenCalledWith(expect.objectContaining({ name: "pc-abc" }));
    expect(readPod).toHaveBeenCalledWith({ namespace: "paperclip-acme", name: "pc-abc-pod" });
  });

  it("deletes the Sandbox CR, pod, and per-run Secret", async () => {
    const deleteCr = vi.fn().mockResolvedValue({});
    const deletePod = vi.fn().mockResolvedValue({});
    const deleteSecret = vi.fn().mockResolvedValue({});
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr },
      core: { deleteNamespacedPod: deletePod, deleteNamespacedSecret: deleteSecret },
      batch: { deleteNamespacedJob: vi.fn() },
    };

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(deleteCr).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "paperclip-acme", name: "pc-abc" }),
    );
    expect(deletePod).toHaveBeenCalledWith({
      namespace: "paperclip-acme",
      name: "pc-abc-pod",
    });
    expect(deleteSecret).toHaveBeenCalledWith({
      namespace: "paperclip-acme",
      name: "pc-abc-env",
    });
  });

  it("is idempotent: resolves cleanly when every resource is already gone (404)", async () => {
    h.clients = {
      custom: { deleteNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()) },
      core: {
        deleteNamespacedPod: vi.fn().mockRejectedValue(notFound()),
        deleteNamespacedSecret: vi.fn().mockRejectedValue(notFound()),
      },
      batch: { deleteNamespacedJob: vi.fn() },
    };

    await expect(
      plugin.definition.onEnvironmentDestroyLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: CONFIG,
        providerLeaseId: "pc-abc",
        leaseMetadata: leaseMetadata(),
      }),
    ).resolves.toBeUndefined();
  });

  it("is a no-op when providerLeaseId is null", async () => {
    const deleteCr = vi.fn();
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr },
      core: { deleteNamespacedPod: vi.fn(), deleteNamespacedSecret: vi.fn() },
      batch: { deleteNamespacedJob: vi.fn() },
    };

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: null,
      leaseMetadata: undefined,
    });

    expect(deleteCr).not.toHaveBeenCalled();
  });

  it("deletes the Job for job-backend leases", async () => {
    const deleteJob = vi.fn().mockResolvedValue({});
    const deleteCr = vi.fn();
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr },
      core: {
        deleteNamespacedPod: vi.fn().mockResolvedValue({}),
        deleteNamespacedSecret: vi.fn().mockResolvedValue({}),
      },
      batch: { deleteNamespacedJob: deleteJob },
    };

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: { inCluster: true, backend: "job" },
      providerLeaseId: "pc-job",
      leaseMetadata: leaseMetadata({ jobName: "pc-job", backend: "job", podName: "pc-job-pod", secretName: "pc-job-env" }),
    });

    expect(deleteJob).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "paperclip-acme", name: "pc-job" }),
    );
    expect(deleteCr).not.toHaveBeenCalled();
  });
});
