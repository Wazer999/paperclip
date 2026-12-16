import { z } from "zod";

export const selfHostedSchema = z.strictObject({
  image: z.string().min(1),
  agents: z.record(z.uuid(), z.strictObject({
    team: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/).optional(),
    company: z.boolean().optional(),
  })),
});

export function resolveStorage(profile: z.infer<typeof selfHostedSchema>, agentId?: string) {
  if (!agentId || !Object.hasOwn(profile.agents, agentId)) {
    throw new Error("Self-hosted sandbox requires a provisioned agent");
  }
  const access = profile.agents[agentId]!;
  const volumes = [{ name: "personal", persistentVolumeClaim: { claimName: "pc-" + agentId } }];
  const mounts: { name: string; mountPath: string; subPath?: string }[] = [
    { name: "personal", mountPath: "/home/paperclip", subPath: "home" },
    { name: "personal", mountPath: "/workspace", subPath: "workspace" },
    { name: "personal", mountPath: "/opt/agent-tools", subPath: "tools" },
  ];
  for (const [name, claimName] of [
    ["team", access.team && "pc-team-" + access.team],
    ["company", access.company && "pc-company"],
  ] as const) {
    if (!claimName) continue;
    volumes.push({ name, persistentVolumeClaim: { claimName } });
    mounts.push({ name, mountPath: "/shared/" + name });
  }
  return { volumes, mounts };
}
