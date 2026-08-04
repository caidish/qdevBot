import { describe, expect, it, vi } from "vitest";
import type { QdevBotSession } from "../../src/agent.js";
import {
  DesktopHarnessCommandExecutor,
  type DesktopHarnessCommandCallbacks,
} from "../../src/desktop/harness-commands.js";

function fixture() {
  const prompt = vi.fn(async () => {});
  const steer = vi.fn();
  const abort = vi.fn(async () => {});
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
      abort,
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
    abort,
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

  it("reports the effective thinking level when the current model clamps xhigh", async () => {
    const item = fixture();
    (item.bot.session.setThinkingLevel as ReturnType<typeof vi.fn>).mockImplementation((level: string) => {
      (item.bot.session as unknown as { thinkingLevel: string }).thinkingLevel = level === "xhigh" ? "high" : level;
    });

    await item.executor.submit("/model thinking xhigh");

    expect(item.emitText).toHaveBeenCalledWith("Thinking level set to: high (xhigh is unavailable for the current model)");
    expect(item.emitState).toHaveBeenCalledOnce();
  });

  it("steers all input during an active Agent turn like the TUI", async () => {
    const item = fixture();
    item.executor.setAgentTurnRunning(true);
    await item.executor.submit("/goal queue add later");
    expect(item.steer).toHaveBeenCalledWith("/goal queue add later");
    expect(item.enqueue).not.toHaveBeenCalled();
  });

  it("routes ordinary abort to the real AgentSession", async () => {
    const item = fixture();

    await item.executor.abort();

    expect(item.abort).toHaveBeenCalledOnce();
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

  it("does not request exit when the Agent reports unfinished critical work", async () => {
    const item = fixture();
    item.prompt.mockImplementationOnce(async () => {
      item.executor.observeTextDelta("A safety finalization is still pending.");
    });

    await item.executor.submit("/quit");

    expect(item.requestExit).not.toHaveBeenCalled();
  });

  it("routes goal queue commands through GoalController", async () => {
    const item = fixture();
    await item.executor.submit("/goal queue add characterize cooldown");
    expect(item.enqueue).toHaveBeenCalledWith("characterize cooldown");
    expect(item.emitState).toHaveBeenCalled();
  });

  it.each([
    ["/goal pause", "pauseGoal", []],
    ["/goal cancel", "cancelAndPromote", []],
    ["/goal skip", "skip", []],
    ["/goal queue rm goal-1", "removeFromQueue", ["goal-1"]],
    ["/goal queue mv goal-1 up", "reorderQueue", ["goal-1", "up"]],
    ["/goal queue mv goal-1 down", "reorderQueue", ["goal-1", "down"]],
    ["/goal queue clear", "clearQueue", []],
  ] as const)("routes %s through GoalController.%s", async (command, method, args) => {
    const item = fixture();

    await item.executor.submit(command);

    expect((item.bot.goalController[method] as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(...args);
    expect(item.emitState).toHaveBeenCalled();
  });

  it("starts a goal with its exact objective and turn budget", async () => {
    const item = fixture();

    await item.executor.submit("/goal start characterize cooldown --turn-budget 2");

    expect(item.bot.goalController.startGoal).toHaveBeenCalledWith({
      objective: "characterize cooldown",
      budgetLimits: { turnBudget: 2 },
    });
    expect(item.bot.goalController.drive).toHaveBeenCalledOnce();
  });

  it("resumes a goal through the persistent controller", async () => {
    const item = fixture();

    await item.executor.submit("/goal resume");

    expect(item.bot.goalController.resumeAndRun).toHaveBeenCalledOnce();
  });

  it("fails goal budget parsing closed without an active goal", async () => {
    const item = fixture();

    await item.executor.submit("/goal budget 100 turns");

    expect(item.prompt).not.toHaveBeenCalled();
    expect(item.emitText).toHaveBeenCalledWith(expect.stringContaining("No active goal"));
  });

  it("delegates free-form goal budget conversion to the Agent only for an active goal", async () => {
    const item = fixture();
    (item.bot.goalController.peekActive as ReturnType<typeof vi.fn>).mockReturnValue({ status: "active" });

    await item.executor.submit("/goal budget 100 turns, 2B tokens, 30h");

    expect(item.prompt).toHaveBeenCalledWith(expect.stringMatching(/100 turns, 2B tokens, 30h/));
    expect(item.prompt).toHaveBeenCalledWith(expect.stringMatching(/set_goal_budget tool exactly once/));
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

  it("shows loop usage without starting the controller when the prompt is missing", async () => {
    const item = fixture();

    await item.executor.submit("/loop");

    expect(item.runLoop).not.toHaveBeenCalled();
    expect(item.emitText).toHaveBeenCalledWith("Usage: /loop [N] <prompt>");
  });

  it("aborts a running loop with its dedicated signal instead of aborting the Agent session", async () => {
    const item = fixture();
    let release!: () => void;
    item.runLoop.mockImplementationOnce(async (options: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => { release = resolve; });
      expect(options.signal.aborted).toBe(true);
      return { stopReason: "aborted", iterations: 0, usage: {}, lastText: "" };
    });
    const running = item.executor.submit("/loop 30 repeat");
    await vi.waitFor(() => expect(item.runLoop).toHaveBeenCalledOnce());

    await item.executor.abort();
    release();
    await running;

    expect(item.abort).not.toHaveBeenCalled();
  });

  it("changes thinking through the existing AgentSession model surface", async () => {
    const item = fixture();
    (item.bot.session.setThinkingLevel as ReturnType<typeof vi.fn>).mockImplementation((level: string) => {
      (item.bot.session as unknown as { thinkingLevel: string }).thinkingLevel = level;
    });
    await item.executor.submit("/model thinking xhigh");
    expect(item.bot.session.setThinkingLevel).toHaveBeenCalledWith("xhigh");
    expect(item.emitText).toHaveBeenCalledWith("Thinking level set to: xhigh");
  });

  it("rejects an invalid thinking level without mutating the Agent session", async () => {
    const item = fixture();

    await item.executor.submit("/model thinking impossible");

    expect(item.bot.session.setThinkingLevel).not.toHaveBeenCalled();
    expect(item.emitText).toHaveBeenCalledWith(expect.stringContaining("Invalid thinking level"));
  });

  it("switches only to a model resolved by the Agent's existing registry", async () => {
    const item = fixture();
    const model = { id: "gpt-5.6-terra", provider: "openai" };
    (item.bot.session.modelRegistry.find as ReturnType<typeof vi.fn>).mockReturnValue(model);

    await item.executor.submit("/model openai/gpt-5.6-terra");

    expect(item.bot.session.modelRegistry.find).toHaveBeenCalledWith("openai", "gpt-5.6-terra");
    expect(item.bot.session.setModel).toHaveBeenCalledWith(model);
  });

  it("reports an unknown model without calling setModel", async () => {
    const item = fixture();

    await item.executor.submit("/model missing/model");

    expect(item.bot.session.setModel).not.toHaveBeenCalled();
    expect(item.emitText).toHaveBeenCalledWith(expect.stringContaining("Model not found"));
  });

  it("forwards compaction instructions through the existing qdevbot compactor", async () => {
    const item = fixture();

    await item.executor.submit("/compact retain calibration");

    expect(item.bot.compact).toHaveBeenCalledWith("retain calibration");
    expect(item.emitState).toHaveBeenCalled();
  });

  it("keeps unknown slash-like input as an ordinary Agent prompt", async () => {
    const item = fixture();

    await item.executor.submit("/future-command exact payload");

    expect(item.prompt).toHaveBeenCalledWith("/future-command exact payload");
  });

  it("does not misroute an /mcp lookalike prefix", async () => {
    const item = fixture();

    await item.executor.submit("/mcpfoo exact payload");

    expect(item.prompt).toHaveBeenCalledWith("/mcpfoo exact payload");
    expect(item.emitText).not.toHaveBeenCalled();
  });

  it.each(["/instrmcp-config", "/params"])("routes %s to the real Desktop InstrMCP settings without UI-side slash parsing", async (command) => {
    const item = fixture();

    await item.executor.submit(command);

    expect(item.requestSettings).toHaveBeenCalledExactlyOnceWith("instrmcp");
    expect(item.prompt).not.toHaveBeenCalled();
  });
});
