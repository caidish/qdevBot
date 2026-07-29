import { describe, expect, it, vi } from "vitest";
import type { QdevBotSession } from "../../src/agent.js";
import { BackgroundTaskManager } from "../../src/background/manager.js";
import {
  DesktopHarnessCommandExecutor,
  type DesktopHarnessCommandCallbacks,
} from "../../src/desktop/harness-commands.js";

function fixture(options: {
  loop?: (input: { signal: AbortSignal }) => Promise<unknown>;
  subagents?: { requestedIds: string[]; remainingIds: string[] };
} = {}) {
  const bgManager = new BackgroundTaskManager();
  const abort = vi.fn(async () => {});
  const runLoop = vi.fn(options.loop ?? (async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { stopReason: "aborted", iterations: 0, usage: {}, lastText: "" };
  }));
  const abortAll = vi.fn(async () => options.subagents ?? { requestedIds: [], remainingIds: [] });
  const bot = {
    session: {
      abort,
      prompt: vi.fn(async () => {}),
      steer: vi.fn(),
      model: null,
      thinkingLevel: "off",
    },
    loopController: { runLoop },
    goalController: {},
    bgManager,
    subagentRunner: { abortAll },
  } as unknown as QdevBotSession;
  const callbacks: DesktopHarnessCommandCallbacks = {
    emitText: vi.fn(),
    emitState: vi.fn(),
    clearView: vi.fn(),
    requestExit: vi.fn(),
    requestSettings: vi.fn(),
    setLoopState: vi.fn(),
  };
  return { executor: new DesktopHarnessCommandExecutor(bot, callbacks), bgManager, abort, abortAll };
}

describe("Desktop harness Stop reconciliation", () => {
  it("waits for cooperative loop, background, and subagent executions to leave", async () => {
    const item = fixture({ subagents: { requestedIds: ["sub-1"], remainingIds: [] } });
    const loop = item.executor.submit("/loop 30 keep working");
    await vi.waitFor(() => expect(item.executor.getExecutionState().modeRunning).toBe(true));

    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    item.bgManager.create({
      toolCallId: "tool-1",
      toolName: "bash",
      args: {},
      triggerReason: "timeout",
      abortExecution: settle,
      executionSettled: settled,
    });

    await expect(item.executor.reconcileForStop(1_000)).resolves.toEqual({
      sessionAbortRequested: true,
      sessionAbortError: null,
      agentTurnRemaining: false,
      modeAbortRequested: true,
      modeRemaining: false,
      background: { requestedIds: ["bg-001"], remainingIds: [] },
      subagents: { requestedIds: ["sub-1"], remainingIds: [] },
    });
    await loop;
    expect(item.abort).toHaveBeenCalledOnce();
    expect(item.abortAll).toHaveBeenCalledWith(1_000);
  });

  it("reports uncooperative mode, background, and subagent work without optimistic clearing", async () => {
    let releaseLoop!: () => void;
    const item = fixture({
      loop: async () => new Promise((resolve) => { releaseLoop = () => resolve({ stopReason: "aborted", iterations: 0, usage: {}, lastText: "" }); }),
      subagents: { requestedIds: ["sub-stuck"], remainingIds: ["sub-stuck"] },
    });
    const loop = item.executor.submit("/loop 30 ignore abort");
    await vi.waitFor(() => expect(item.executor.getExecutionState().modeRunning).toBe(true));
    item.bgManager.create({
      toolCallId: "tool-stuck",
      toolName: "instrmcp",
      args: {},
      triggerReason: "user",
      abortExecution: vi.fn(),
      executionSettled: new Promise<void>(() => {}),
    });

    const result = await item.executor.reconcileForStop(25);
    expect(result).toMatchObject({
      modeAbortRequested: true,
      modeRemaining: true,
      background: { requestedIds: ["bg-001"], remainingIds: ["bg-001"] },
      subagents: { requestedIds: ["sub-stuck"], remainingIds: ["sub-stuck"] },
    });
    expect(item.executor.getExecutionState().modeRunning).toBe(true);

    releaseLoop();
    await loop;
  });

  it("preserves session abort failure and an active turn as explicit reconciliation evidence", async () => {
    const item = fixture();
    item.abort.mockRejectedValueOnce(new Error("agent transport hung"));
    item.executor.setAgentTurnRunning(true);

    await expect(item.executor.reconcileForStop(25)).resolves.toMatchObject({
      sessionAbortRequested: true,
      sessionAbortError: "agent transport hung",
      agentTurnRemaining: true,
    });
    expect(item.executor.getExecutionState().agentTurnRunning).toBe(true);
  });

  it("bounds a hung AgentSession abort instead of hanging Desktop Stop", async () => {
    const item = fixture();
    item.abort.mockImplementationOnce(async () => new Promise<void>(() => {}));

    await expect(item.executor.reconcileForStop(25)).resolves.toMatchObject({
      sessionAbortRequested: true,
      sessionAbortError: "Agent session abort did not settle within 25 milliseconds.",
    });
  });
});
