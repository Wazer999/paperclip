import { describe, expect, it } from "vitest";
import { parseKubernetesProviderConfig } from "../../src/types.js";
import { buildSandboxCrManifest } from "../../src/sandbox-cr-builder.js";
import { resolveStorage } from "../../src/self-hosted.js";

const agent = "00000000-0000-4000-8000-000000000001";
const profile = { image: "localhost/agent:1", agents: { [agent]: { team: "dev", company: true } } };
const config = { inCluster: true, egressMode: "cilium", selfHosted: profile };

describe("self-hosted runtime", () => {
  it("rejects incompatible configurations", () => {
    for (const change of [{ backend: "job" }, { egressMode: "standard" }, { companySlug: "other" }]) {
      expect(() => parseKubernetesProviderConfig({ ...config, ...change })).toThrow();
    }
  });

  it("requires a provisioned agent and never infers shared access", () => {
    expect(() => resolveStorage(profile, undefined)).toThrow();
    expect(() => resolveStorage(profile, "unknown")).toThrow();
    expect(resolveStorage({ ...profile, agents: { [agent]: {} } }, agent).volumes).toHaveLength(1);
  });

  it("mounts the same claims across runs and confines sudo to a user namespace", () => {
    for (const sandboxName of ["first", "second"]) {
      const cr = buildSandboxCrManifest({
        sandboxName, namespace: "paperclip-test", adapterType: "codex_local", image: profile.image,
        envSecretName: "env", serviceAccountName: "tenant", labels: {}, resources: {},
        storage: resolveStorage(profile, agent),
      });
      expect(cr).toMatchObject({ spec: { podTemplate: { spec: {
        hostUsers: false, automountServiceAccountToken: false,
        volumes: expect.arrayContaining([agent, "team-dev", "company"].map(id =>
          expect.objectContaining({ persistentVolumeClaim: { claimName: "pc-" + id } }))),
        containers: [{
          securityContext: { runAsUser: 1000, allowPrivilegeEscalation: true, readOnlyRootFilesystem: false },
          resources: { limits: { cpu: "1", memory: "1Gi", "ephemeral-storage": "1Gi" } },
        }],
      } } } });
    }
  });
});
