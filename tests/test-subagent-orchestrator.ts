import { describe, it, expect, vi } from "vitest";
import type { RoleConfig, SubagentResult, SubagentRunOptions } from "../src/subagent/types.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";

function fakeRole(role: string, mcpAccess: RoleConfig["mcpAccess"]): RoleConfig {
  return {
    role,
    label: role,
    workspaceFiles: [],
    baseTools: [],
    customTools: [],
    mcpAccess,
    maxTurns: 100,
    maxTokens: 100000,
    promptBody: "",
  };
}

function fakeResult(role: string, status: SubagentResult["status"] = "completed"): SubagentResult {
  return {
    role,
    task: "task",
    status,
    findings: [`finding for ${role}`],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, turns: 1 },
    transcriptPath: `/tmp/transcript-${role}.jsonl`,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function makeRunner(impl?: (opts: SubagentRunOptions) => Promise<SubagentResult>): { run: ReturnType<typeof vi.fn> } {
  return {
    run: vi.fn(impl ?? (async (opts: SubagentRunOptions) => fakeResult(opts.role))),
  };
}

const ROLES = new Map<string, RoleConfig>([
  ["reader-a", fakeRole("reader-a", "shared-readonly")],
  ["reader-b", fakeRole("reader-b", "shared-readonly")],
  ["reader-c", fakeRole("reader-c", "shared-readonly")],
  ["writer", fakeRole("writer", "own-readwrite")],
]);

describe("DelegateOrchestrator.runMany", () => {
  it("returns [] for empty tasks", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const out = await orch.runMany([], { roles: ROLES });
    expect(out).toEqual([]);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("runs a single task and returns one result", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const out = await orch.runMany(
      [{ role: "reader-a", task: "x" }],
      { roles: ROLES },
    );
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe("completed");
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it("runs read-only roles in parallel with bounded cap", async () => {
    let inFlight = 0;
    let max = 0;
    const runner = makeRunner(async (opts) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await delay(15);
      inFlight--;
      return fakeResult(opts.role);
    });
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = ["reader-a", "reader-b", "reader-c", "reader-a", "reader-b"]
      .map(r => ({ role: r, task: "x" }));
    const out = await orch.runMany(tasks, { roles: ROLES }, { maxConcurrency: 2 });
    expect(out).toHaveLength(5);
    expect(max).toBe(2);
  });

  it("serializes writer roles strictly", async () => {
    const events: string[] = [];
    const runner = makeRunner(async (opts) => {
      events.push(`start-${opts.task}`);
      await delay(10);
      events.push(`end-${opts.task}`);
      return fakeResult(opts.role);
    });
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "writer", task: "w1" },
      { role: "writer", task: "w2" },
    ];
    await orch.runMany(tasks, { roles: ROLES });
    expect(events).toEqual(["start-w1", "end-w1", "start-w2", "end-w2"]);
  });

  it("preserves input order with mixed reader/writer batch", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "reader-a", task: "1" },
      { role: "writer", task: "2" },
      { role: "reader-b", task: "3" },
    ];
    const out = await orch.runMany(tasks, { roles: ROLES });
    expect(out.map(r => r.role)).toEqual(["reader-a", "writer", "reader-b"]);
  });

  it("returns synthetic error for unknown roles, runs siblings", async () => {
    const runner = makeRunner();
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "ghost-role", task: "1" },
      { role: "reader-a", task: "2" },
    ];
    const out = await orch.runMany(tasks, { roles: ROLES });
    expect(out[0].status).toBe("error");
    expect(out[0].errorMessage).toMatch(/ghost-role/);
    expect(out[1].status).toBe("completed");
    expect(runner.run).toHaveBeenCalledTimes(1); // ghost-role never invoked
  });

  it("wraps thrown child as error, siblings continue", async () => {
    const runner = makeRunner(async (opts) => {
      if (opts.task === "boom") throw new Error("kaboom");
      return fakeResult(opts.role);
    });
    const orch = new DelegateOrchestrator(runner as any);
    const tasks = [
      { role: "reader-a", task: "ok" },
      { role: "reader-b", task: "boom" },
      { role: "reader-c", task: "ok" },
    ];
    const out = await orch.runMany(tasks, { roles: ROLES });
    expect(out[0].status).toBe("completed");
    expect(out[1].status).toBe("error");
    expect(out[1].errorMessage).toMatch(/kaboom/);
    expect(out[2].status).toBe("completed");
  });

  it("emits delegate_start and delegate_end trace events", async () => {
    const runner = makeRunner();
    const trace = {
      recordDelegateStart: vi.fn(),
      recordDelegateEnd: vi.fn(),
    };
    const orch = new DelegateOrchestrator(runner as any, trace as any);
    await orch.runMany(
      [{ role: "reader-a", task: "1" }, { role: "writer", task: "2" }],
      { roles: ROLES },
      { maxConcurrency: 4 },
    );
    expect(trace.recordDelegateStart).toHaveBeenCalledWith(2, ["reader-a", "writer"], 4);
    expect(trace.recordDelegateEnd).toHaveBeenCalledTimes(1);
    const endArg = trace.recordDelegateEnd.mock.calls[0][0];
    expect(endArg.count).toBe(2);
    expect(endArg.ok).toBe(2);
    expect(endArg.partial).toBe(0);
    expect(endArg.failed).toBe(0);
    expect(endArg.total_tokens).toBe(300); // 150 each
    expect(typeof endArg.latency_ms).toBe("number");
  });

  it("classifies partial child results separately from failed in delegate_end", async () => {
    const runner = makeRunner(async (opts) => fakeResult(opts.role, opts.task === "p" ? "partial" : "completed"));
    const trace = {
      recordDelegateStart: vi.fn(),
      recordDelegateEnd: vi.fn(),
    };
    const orch = new DelegateOrchestrator(runner as any, trace as any);
    await orch.runMany(
      [
        { role: "reader-a", task: "ok" },
        { role: "reader-b", task: "p" },
      ],
      { roles: ROLES },
    );
    const endArg = trace.recordDelegateEnd.mock.calls[0][0];
    expect(endArg.count).toBe(2);
    expect(endArg.ok).toBe(1);
    expect(endArg.partial).toBe(1);
    expect(endArg.failed).toBe(0);
  });
});
