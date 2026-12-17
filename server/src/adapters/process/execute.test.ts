import { describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "../types.js";
import { execute } from "./execute.js";

describe("process adapter", () => {
  it("uses the assigned sandbox for the command and its instruction file", async () => {
    const remoteExecute = vi.fn(async () => ({
      exitCode: 0, signal: null, timedOut: false, stdout: "/workspace/job\n", stderr: "",
    }));
    const result = await execute({
      runId: "run",
      agent: { id: "agent", companyId: "company" },
      context: { connectionInstructions: { text: "runtime directions" } },
      config: { command: "/bin/pwd", args: ["--physical"] },
      executionTarget: {
        kind: "remote", transport: "sandbox", remoteCwd: "/workspace/job",
        providerKey: "kubernetes", runner: { execute: remoteExecute },
      },
      onLog: async () => {},
    } as unknown as AdapterExecutionContext);

    expect(result.exitCode).toBe(0);
    expect(remoteExecute).toHaveBeenLastCalledWith(expect.objectContaining({
      command: "/bin/sh",
      args: ["-c", expect.stringContaining("PAPERCLIP_CONNECTION_INSTRUCTIONS_FILE"), "paperclip", "/bin/pwd", "--physical"],
      cwd: "/workspace/job",
      stdin: JSON.stringify({ text: "runtime directions" }),
    }));
  });
});
