import { describe, expect, it } from "vitest";
import { parseKubernetesProviderConfig } from "../../src/types.js";
import { buildSandboxCrManifest } from "../../src/sandbox-cr-builder.js";
import { resolveStorage } from "../../src/self-hosted.js";

const agent = "00000000-0000-4000-8000-000000000001";
const workspace = "00000000-0000-4000-8000-000000000002";
const profile = { image: "localhost/agent:1", companyMiB: 1024, workspaceMiB: 4096 };
const config = { inCluster: true, egressMode: "cilium", selfHosted: profile };

describe("self-hosted runtime", () => {
  it("rejects incompatible configurations", () => {
    for (const change of [
      { backend: "job" }, { egressMode: "standard" }, { companySlug: "other" },
      { adapters: [] }, { egressAllowCidrs: ["0.0.0.0/0"] },
    ]) {
      expect(() => parseKubernetesProviderConfig({ ...config, ...change })).toThrow();
    }
  });

  it("requires a saved agent identity and scopes workspace sharing to the assigned workspace", () => {
    expect(() => resolveStorage(profile, undefined)).toThrow();
    expect(() => resolveStorage(profile, "unknown")).toThrow();
    expect(resolveStorage({ image: profile.image }, agent).volumes).toHaveLength(1);
    expect(resolveStorage(profile, agent).claims).not.toContainEqual({ name: "pc-workspace-" + workspace, sizeMiB: 4096 });
    expect(resolveStorage(profile, agent, workspace).claims).toContainEqual({ name: "pc-workspace-" + workspace, sizeMiB: 4096 });
  });

  it("mounts the same claims across runs and confines sudo to a user namespace", () => {
    for (const sandboxName of ["first", "second"]) {
      const cr = buildSandboxCrManifest({
        sandboxName, namespace: "paperclip-test", adapterType: "codex_local", image: profile.image,
        envSecretName: "env", serviceAccountName: "tenant", labels: {}, resources: {},
        storage: resolveStorage(profile, agent, workspace),
      });
      expect(cr).toMatchObject({ spec: { podTemplate: { spec: {
        hostUsers: false, automountServiceAccountToken: false,
        volumes: expect.arrayContaining([agent, "workspace-" + workspace, "company"].map(id =>
          expect.objectContaining({ persistentVolumeClaim: { claimName: "pc-" + id } }))),
        containers: [{
          securityContext: { runAsUser: 1000, allowPrivilegeEscalation: true, readOnlyRootFilesystem: false },
          resources: { limits: { cpu: "1", memory: "1Gi", "ephemeral-storage": "1Gi" } },
        }],
      } } } });
    }
  });
});
