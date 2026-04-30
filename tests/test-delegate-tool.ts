import { describe, it, expect, vi } from "vitest";
import type { RoleConfig, SubagentResult } from "../src/subagent/types.js";
import { createDelegateTool } from "../src/tools/delegate.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";

function fakeRole(role: string, mcpAccess: RoleConfig["mcpAccess"]): RoleConfig {
  return {
    role,
    label: role.charAt(0).toUpperCase() + role.slice(1),
    workspaceFiles: [],
    baseTools: [],
    customTools: [],
    mcpAccess,
    maxTurns: 100,
    maxTokens: 100000,
    promptBody: "First-line blurb for " + role,
  };
}

function fakeResult(role: string): SubagentResult {
  return {
    role,
    task: "x",
    status: "completed",
    findings: [`f-${role}`],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 1 },
    transcriptPath: `/tmp/${role}.jsonl`,
  };
}

const ROLES = new Map<string, RoleConfig>([
  ["scout", fakeRole("scout", "shared-readonly")],
  ["worker", fakeRole("worker", "own-readwrite")],
]);

describe("delegate tool", () => {
  it("description lists available roles", () => {
    const orch = new DelegateOrchestrator({ run: vi.fn() } as any);
    const tool = createDelegateTool(orch, ROLES);
    expect(tool.description).toContain("scout");
    expect(tool.description).toContain("worker");
  });

  it("rejects empty tasks array via schema", () => {
    const orch = new DelegateOrchestrator({ run: vi.fn() } as any);
    const tool = createDelegateTool(orch, ROLES);
    // typebox schema should encode minItems
    const params = tool.parameters as any;
    expect(params.properties.tasks.minItems).toBe(1);
    expect(params.properties.tasks.maxItems).toBe(8);
  });

  it("calls orchestrator with passed tasks and returns array of summaries", async () => {
    const runner = { run: vi.fn(async (opts: any) => fakeResult(opts.role)) };
    const orch = new DelegateOrchestrator(runner as any);
    const tool = createDelegateTool(orch, ROLES);
    const out = await tool.execute("call-1", {
      tasks: [
        { role: "scout", task: "find x" },
        { role: "scout", task: "find y" },
      ],
    } as any) as any;
    expect(runner.run).toHaveBeenCalledTimes(2);
    const text = out.content[0].text;
    const parsed = JSON.parse(text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].role).toBe("scout");
    expect(parsed[0].status).toBe("completed");
    expect(parsed[0].findings).toEqual(["f-scout"]);
  });
});
