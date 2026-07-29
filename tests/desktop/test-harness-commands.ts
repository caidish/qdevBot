import { describe, expect, it, vi } from "vitest";
import type { QdevBotSession } from "../../src/agent.js";
import {
  DesktopHarnessCommandExecutor,
  type DesktopHarnessCommandCallbacks,
} from "../../src/desktop/harness-commands.js";

function fixture() {
  const prompt = vi.fn(async () => {});
  const steer = vi.fn();
  const enqueue = vi.fn();
  const clearView = vi.fn();
  const requestExit = vi.fn();
  const requestSettings = vi.fn();
  const emitText = vi.fn();
  const emitState = vi.fn();
  const setLoopState = vi.fn();
  const runLoop = vi.fn(async (options: { onIteration?: (value: { iteration: number }) => void }) => {
    options.onIteration?.({ iteration: 1 });
    return { stopReason: "model_stop", iterations: 1, usage: {}, lastText: "done" };
  });
  const goalView = { active: null, queue: [] };
  const bot = {
    session: {
      prompt,
      steer,
      model: {
        id: "model",
        name: "Model",
        provider: "provider",
        contextWindow: 100_000,
        reasoning: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      thinkingLevel: "high",
      setThinkingLevel: vi.fn(),
      setModel: vi.fn(async () => {}),
      modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
      getActiveToolNames: vi.fn(() => []),
    },
    config: { agent: { defaultModel: "provider/model", thinkingLevel: "high" } },
    compact: vi.fn(async () => {}),
    getWorkspaceIndexer: vi.fn(() => null),
    getContextUsage: vi.fn(() => undefined),
    instrMCPAdapter: null,
    loopController: { runLoop },
    goalController: {
      listQueue: vi.fn(() => goalView),
      peekActive: vi.fn(() => null),
      startGoal: vi.fn(),
      drive: vi.fn(async () => []),
      resumeAndRun: vi.fn(),
      pauseGoal: vi.fn(),
      cancelAndPromote: vi.fn(),
      skip: vi.fn(),
      enqueue,
      removeFromQueue: vi.fn(),
      reorderQueue: vi.fn(),
      clearQueue: vi.fn(),
    },
  } as unknown as QdevBotSession;
  const callbacks: DesktopHarnessCommandCallbacks = {
    emitText,
    emitState,
    clearView,
    requestExit,
    requestSettings,
    setLoopState,
  };
  return {
    executor: new DesktopHarnessCommandExecutor(bot, callbacks),
    prompt,
    steer,
    enqueue,
    clearView,
    requestExit,
    requestSettings,
    emitText,
    emitState,
    setLoopState,
    runLoop,
    bot,
  };
}

describe("Desktop harness command parity", () => {
  it("forwards ordinary input to the real AgentSession", async () => {
    const item = fixture();
    await item.executor.submit("measure the device");
    expect(item.prompt).toHaveBeenCalledWith("measure the device");
  });

  it("steers all input during an active Agent turn like the TUI", async () => {
    const item = fixture();
    item.executor.setAgentTurnRunning(true);
    await item.executor.submit("/goal queue add later");
    expect(item.steer).toHaveBeenCalledWith("/goal queue add later");
    expect(item.enqueue).not.toHaveBeenCalled();
  });

  it("handles help/clear locally and preserves the TUI Agent-approved exit guard", async () => {
    const item = fixture();
    await item.executor.submit("/help");
    await item.executor.submit("/clear");
    let finishExit!: () => void;
    item.prompt.mockImplementationOnce(async () => new Promise<void>((resolve) => { finishExit = resolve; }));
    const exit = item.executor.submit("/exit");
    await Promise.resolve();
    item.executor.observeTextDelta("No critical work. **YES EXIT**");
    finishExit();
    await exit;
    expect(item.emitText).toHaveBeenCalledWith(expect.stringContaining("Available commands"));
    expect(item.clearView).toHaveBeenCalledOnce();
    expect(item.requestExit).toHaveBeenCalledOnce();
    expect(item.prompt).toHaveBeenCalledWith(expect.stringContaining("**YES EXIT**"));
  });

  it("treats a second /exit during the guard as the TUI force-exit path", async () => {
    const item = fixture();
    let finishExit!: () => void;
    item.prompt.mockImplementationOnce(async () => new Promise<void>((resolve) => { finishExit = resolve; }));
    const first = item.executor.submit("/exit");
    await Promise.resolve();
    await item.executor.submit("/exit");
    finishExit();
    await first;
    expect(item.requestExit).toHaveBeenCalledOnce();
  });

  it("routes goal queue commands through GoalController", async () => {
    const item = fixture();
    await item.executor.submit("/goal queue add characterize cooldown");
    expect(item.enqueue).toHaveBeenCalledWith("characterize cooldown");
    expect(item.emitState).toHaveBeenCalled();
  });

  it("runs loop mode through LoopController and publishes live loop state", async () => {
    const item = fixture();
    await item.executor.submit("/loop 3 inspect station");
    expect(item.runLoop).toHaveBeenCalledWith(expect.objectContaining({
      firstMessage: "inspect station",
      maxIterations: 3,
    }));
    expect(item.setLoopState).toHaveBeenNthCalledWith(1, { active: true, iteration: 0, maxIterations: 3 });
    expect(item.setLoopState).toHaveBeenCalledWith({ active: true, iteration: 1, maxIterations: 3 });
    expect(item.setLoopState).toHaveBeenLastCalledWith({ active: false, iteration: 0, maxIterations: 3 });
  });

  it("changes thinking through the existing AgentSession model surface", async () => {
    const item = fixture();
    await item.executor.submit("/model thinking xhigh");
    expect(item.bot.session.setThinkingLevel).toHaveBeenCalledWith("xhigh");
    expect(item.emitText).toHaveBeenCalledWith("Thinking level set to: xhigh");
  });

  it.each(["/instrmcp-config", "/params"])("routes %s to the real Desktop InstrMCP settings without UI-side slash parsing", async (command) => {
    const item = fixture();

    await item.executor.submit(command);

    expect(item.requestSettings).toHaveBeenCalledExactlyOnceWith("instrmcp");
    expect(item.prompt).not.toHaveBeenCalled();
  });
});
