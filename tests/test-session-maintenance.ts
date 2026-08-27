import { describe, expect, it, vi } from "vitest";
import { BackgroundTaskManager } from "../src/background/index.js";
import { runSessionMaintenance } from "../src/session-maintenance.js";

function fixture(overrides: Record<string, unknown> = {}) {
  const background = new BackgroundTaskManager();
  const followUp = vi.fn();
  const compact = vi.fn(async () => undefined);
  const bot = {
    session: { isCompacting: false, pendingMessageCount: 0, followUp },
    compactionConfig: { enabled: true, autoThreshold: 90 },
    getContextUsage: () => ({ tokens: 95, contextWindow: 100, percent: 95 }),
    compact,
    bgManager: background,
    ...overrides,
  } as any;
  return { bot, background, compact, followUp };
}

describe("shared Session maintenance", () => {
  it("auto-compacts and forwards completed background work after the agent becomes idle", async () => {
    const { bot, background, compact, followUp } = fixture();
    const task = background.create({
      toolCallId: "tool-1",
      toolName: "measure",
      args: {},
      triggerReason: "timeout",
    });
    background.complete(task.id, { ok: true });

    await expect(runSessionMaintenance(bot)).resolves.toEqual({
      compacted: true,
      backgroundNotifications: 1,
    });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(followUp).toHaveBeenCalledTimes(1);
    expect(followUp.mock.calls[0][0]).toContain(`Background task ${task.id} (measure) completed.`);
  });

  it("is single-flight across concurrent lifecycle and background completion triggers", async () => {
    let release!: () => void;
    const compactPending = new Promise<void>((resolve) => { release = resolve; });
    const { bot, compact, followUp } = fixture({ compact: vi.fn(() => compactPending) });

    const first = runSessionMaintenance(bot);
    const second = runSessionMaintenance(bot);
    expect(first).toBe(second);
    release();
    await Promise.all([first, second]);
    expect(compact).not.toHaveBeenCalled();
    expect((bot.compact as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect(followUp).not.toHaveBeenCalled();
  });

  it("does not compact or drain notifications while the surface is no longer idle", async () => {
    const { bot, background, compact, followUp } = fixture();
    const task = background.create({ toolCallId: "tool-1", toolName: "read", args: {}, triggerReason: "user" });
    background.complete(task.id, "done");

    await expect(runSessionMaintenance(bot, { shouldContinue: () => false })).resolves.toEqual({
      compacted: false,
      backgroundNotifications: 0,
    });
    expect(compact).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
    expect(background.drainNotifications()).toHaveLength(1);
  });
});
