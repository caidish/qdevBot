/**
 * P3-T1 — Goal mode integration (mocked session):
 *   - update_goal(complete) stops the driver (model_stop) and clears the record.
 *   - update_goal(blocked) stops with blocked.
 *   - turn budget → blocks at the continuation boundary (turnsUsed counts
 *     continuation turns); token/wall-clock budget → mid-prompt abort safety net.
 *   - the goal reminder (<untrusted_objective> + recap when enabled) rides the
 *     message that leads each continuation turn — once per turn, not per step.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { GoalController } from "../src/goal/controller.js";
import { buildGoalReminder } from "../src/goal/injector.js";
import type { GoalState } from "../src/goal/store.js";
import type { GoalConfig, LoopConfig, RecapConfig } from "../src/config.js";

// ── Mock session ────────────────────────────────────────────────────────

class MockSession {
  messages: unknown[] = [];
  promptCount = 0;
  /** Each message handed to prompt() — used to assert boundary injection. */
  promptMessages: string[] = [];
  lastText = "";
  contextTokens = 0;
  aborted = false;
  private listeners = new Set<(e: unknown) => void>();
  constructor(
    private onPrompt?: (idx: number, s: MockSession) => void | Promise<void>,
    readonly sessionId = "goal-sess",
  ) {}
  subscribe(l: (e: unknown) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emitTurnEnd(usage: { input?: number; output?: number; totalTokens?: number } = {}, text?: string): void {
    const message: Record<string, unknown> = { role: "assistant", usage };
    if (text !== undefined) message.content = [{ type: "text", text }];
    for (const l of this.listeners) l({ type: "turn_end", message, toolResults: [] });
  }
  async prompt(message?: string): Promise<void> {
    if (typeof message === "string") this.promptMessages.push(message);
    await this.onPrompt?.(this.promptCount++, this);
  }
  async abort(): Promise<void> {
    this.aborted = true;
  }
  getLastAssistantText(): string | undefined {
    return this.lastText;
  }
  getContextUsage() {
    return { tokens: this.contextTokens, contextWindow: 200_000, percent: 0 };
  }
}
const asSession = (m: MockSession): AgentSession => m as unknown as AgentSession;

// ── Fixtures ────────────────────────────────────────────────────────────

let dir: string;
let ids: number;
const loopConfig: LoopConfig = { maxIterationsDefault: 10, hardCap: 50 };
const goalConfig: GoalConfig = {
  defaultBudget: {}, // no implicit budget in these tests unless overridden
  queue: { spawnCap: { maxEnqueuesPerRun: 3, maxQueueLength: 10 } },
};
const recapOff: RecapConfig = { enabled: false, maxChars: 1500 };

function makeController(session: MockSession, recapConfig: RecapConfig = recapOff): GoalController {
  const c = new GoalController({
    goalConfig,
    loopConfig,
    recapConfig,
    goalsDir: dir,
    idGen: () => `g-${++ids}`,
  });
  c.attachSession(asSession(session));
  return c;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qdevbot-goalmode-"));
  ids = 0;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ── update_goal stop lever ──────────────────────────────────────────────

describe("goal mode — update_goal stops the driver", () => {
  it("complete → model_stop and clears the active record", async () => {
    let controller!: GoalController;
    const session = new MockSession(async (idx) => {
      if (idx === 0) {
        const tool = controller.tools.find((t) => t.name === "update_goal")!;
        await tool.execute("tc-1", { status: "complete" }, undefined, undefined, undefined as never);
      }
    });
    controller = makeController(session);
    controller.startGoal({ objective: "create result.txt with 42" });

    const result = await controller.runGoal();
    expect(result.stopReason).toBe("model_stop");
    expect(result.iterations).toBe(1);
    expect(controller.peekActive()).toBeNull(); // record cleared
    expect(controller.getLastCompleted()?.status).toBe("complete");
  });

  it("blocked → blocked, goal stays resumable", async () => {
    let controller!: GoalController;
    const session = new MockSession(async (idx) => {
      if (idx === 0) {
        const tool = controller.tools.find((t) => t.name === "update_goal")!;
        await tool.execute("tc-1", { status: "blocked" }, undefined, undefined, undefined as never);
      }
    });
    controller = makeController(session);
    controller.startGoal({ objective: "impossible thing" });

    const result = await controller.runGoal();
    expect(result.stopReason).toBe("blocked");
    expect(controller.peekActive()?.status).toBe("blocked");
    expect(controller.peekActive()?.terminalReason).toBe("model");
  });

  it("update_goal is a no-op message when no goal is active", async () => {
    const session = new MockSession();
    const controller = makeController(session);
    const tool = controller.tools.find((t) => t.name === "update_goal")!;
    const r = await tool.execute("tc-1", { status: "complete" }, undefined, undefined, undefined as never);
    const payload = JSON.parse((r as { content: { text: string }[] }).content[0].text);
    expect(payload.acknowledged).toBe(false);
    expect(payload.message).toMatch(/no active goal/i);
  });
});

// ── Budget enforcement ──────────────────────────────────────────────────

describe("goal mode — budget enforcement", () => {
  it("turn budget blocks at the continuation boundary (counts continuation turns, not steps)", async () => {
    // Each prompt() converges (one internal turn) and never completes the goal.
    // The turn counter advances once per continuation turn, at the boundary —
    // so a single converged turn with many steps does NOT exhaust a turn budget.
    const session = new MockSession((_idx, s) => {
      s.emitTurnEnd({ output: 5, totalTokens: 100 });
    });
    const controller = makeController(session);
    controller.startGoal({ objective: "needs many turns", budgetLimits: { turnBudget: 2 } });

    const result = await controller.runGoal();
    expect(result.stopReason).toBe("budget");
    expect(result.iterations).toBe(2); // exactly two continuation turns ran
    const g = controller.peekActive();
    expect(g?.status).toBe("blocked");
    expect(g?.terminalReason).toBe("budget");
    expect(g?.turnsUsed).toBe(2); // continuation turns, not internal steps
    expect(session.aborted).toBe(false); // boundary stop, not a mid-prompt abort
  });

  it("token budget aborts mid-prompt — the safety net for a non-converging turn", async () => {
    // A single prompt() that never converges (the real runaway risk). The
    // per-step guard must abort it mid-prompt before the next boundary.
    const session = new MockSession((_idx, s) => {
      let t = 0;
      for (let i = 0; i < 50 && !s.aborted; i++) {
        t += 100;
        s.emitTurnEnd({ output: 5, totalTokens: t });
      }
    });
    const controller = makeController(session);
    controller.startGoal({ objective: "runaway turn", budgetLimits: { tokenBudget: 250 } });

    const result = await controller.runGoal();
    expect(result.stopReason).toBe("budget");
    const g = controller.peekActive();
    expect(g?.status).toBe("blocked");
    expect(g?.terminalReason).toBe("budget");
    expect(session.aborted).toBe(true); // aborted mid-prompt
  });
});

// ── Durability & resume (P4) ────────────────────────────────────────────

describe("goal mode — durability & resume", () => {
  it("pauseOnInterrupt: an aborted run parks the active goal as paused", async () => {
    const ac = new AbortController();
    const session = new MockSession((_idx, s) => {
      for (let i = 0; i < 20 && !s.aborted; i++) s.emitTurnEnd({ totalTokens: 10 });
    });
    // Abort on the first internal turn (user hits Esc mid-run).
    session.subscribe((e) => {
      if ((e as { type: string }).type === "turn_end") ac.abort();
    });
    const controller = makeController(session);
    controller.startGoal({ objective: "long task, no budget" }); // would run forever

    const result = await controller.runGoal({ signal: ac.signal });
    expect(result.stopReason).toBe("aborted");
    expect(controller.peekActive()?.status).toBe("paused"); // resumable
  });

  it("reload() demotes a persisted active goal to paused (restart)", () => {
    const session = new MockSession();
    const controller = makeController(session);
    controller.startGoal({ objective: "persisted goal" });
    expect(controller.peekActive()?.status).toBe("active");

    controller.reload(); // simulate process restart re-reading the sidecar
    expect(controller.peekActive()?.status).toBe("paused");
    expect(controller.peekActive()?.objective).toBe("persisted goal");
  });

  it("resumeAndRun re-activates a paused goal and drives it to completion", async () => {
    let controller!: GoalController;
    const session = new MockSession(async () => {
      const tool = controller.tools.find((t) => t.name === "update_goal")!;
      await tool.execute("tc-1", { status: "complete" }, undefined, undefined, undefined as never);
    });
    controller = makeController(session);
    controller.startGoal({ objective: "X" });
    controller.pauseGoal();
    expect(controller.peekActive()?.status).toBe("paused");

    const result = await controller.resumeAndRun();
    expect(result.stopReason).toBe("model_stop");
    expect(controller.peekActive()).toBeNull(); // completed after resume
  });
});

// ── Queue & auto-drain (P5) ─────────────────────────────────────────────

/** A controller whose model completes the current goal on its first prompt. */
function autoCompletingController(): { controller: GoalController; session: MockSession } {
  let controller!: GoalController;
  const session = new MockSession(async () => {
    const tool = controller.tools.find((t) => t.name === "update_goal")!;
    await tool.execute("tc", { status: "complete" }, undefined, undefined, undefined as never);
  });
  controller = makeController(session);
  return { controller, session };
}

describe("goal mode — queue auto-drain", () => {
  it("completing the active goal auto-promotes and drains the queue (FIFO)", async () => {
    const { controller } = autoCompletingController();
    controller.startGoal({ objective: "A" });
    controller.enqueue("B");
    controller.enqueue("C");

    const results = await controller.drive();
    expect(results).toHaveLength(3); // A, B, C
    expect(results.every((r) => r.stopReason === "model_stop")).toBe(true);
    expect(controller.peekActive()).toBeNull();
    expect(controller.listQueue().queue).toEqual([]);
  });

  it("a blocked goal parks the queue (no auto-promote); skip drops it and promotes next", async () => {
    const session = new MockSession((_idx, s) => {
      for (let i = 0; i < 20 && !s.aborted; i++) s.emitTurnEnd({ totalTokens: 10 });
    });
    const controller = makeController(session);
    controller.startGoal({ objective: "A", budgetLimits: { turnBudget: 1 } });
    controller.enqueue("B");

    const results = await controller.drive();
    expect(results).toHaveLength(1);
    expect(results[0].stopReason).toBe("budget");
    expect(controller.peekActive()?.status).toBe("blocked"); // A parked
    expect(controller.listQueue().queue.map((q) => q.objective)).toEqual(["B"]); // not promoted

    const promoted = controller.skip();
    expect(promoted?.objective).toBe("B");
    expect(controller.peekActive()?.objective).toBe("B");
    expect(controller.listQueue().queue).toEqual([]);
  });

  it("cancelAndPromote drops the active goal and advances to the next", () => {
    const session = new MockSession();
    const controller = makeController(session);
    controller.startGoal({ objective: "A" });
    controller.enqueue("B");
    const promoted = controller.cancelAndPromote();
    expect(promoted?.objective).toBe("B");
    expect(controller.peekActive()?.objective).toBe("B");
    expect(controller.listQueue().queue).toEqual([]);
  });
});

describe("goal mode — enqueue_goal spawn cap", () => {
  function cappedController(cap: { maxEnqueuesPerRun: number; maxQueueLength: number }): GoalController {
    const session = new MockSession();
    const c = new GoalController({
      goalConfig: { defaultBudget: {}, queue: { spawnCap: cap } },
      loopConfig,
      recapConfig: recapOff,
      goalsDir: dir,
      idGen: () => `g-${++ids}`,
    });
    c.attachSession(asSession(session));
    return c;
  }
  async function enqueueViaTool(c: GoalController, objective: string): Promise<{ acknowledged: boolean; message: string }> {
    const tool = c.tools.find((t) => t.name === "enqueue_goal")!;
    const r = await tool.execute("tc", { objective }, undefined, undefined, undefined as never);
    return JSON.parse((r as { content: { text: string }[] }).content[0].text);
  }

  it("refuses model enqueues past the per-run limit", async () => {
    const c = cappedController({ maxEnqueuesPerRun: 2, maxQueueLength: 100 });
    expect((await enqueueViaTool(c, "x1")).acknowledged).toBe(true);
    expect((await enqueueViaTool(c, "x2")).acknowledged).toBe(true);
    const third = await enqueueViaTool(c, "x3");
    expect(third.acknowledged).toBe(false);
    expect(third.message).toMatch(/per-run limit/i);
    expect(c.listQueue().queue).toHaveLength(2);
  });

  it("refuses model enqueues when the queue is full", async () => {
    const c = cappedController({ maxEnqueuesPerRun: 100, maxQueueLength: 2 });
    expect((await enqueueViaTool(c, "x1")).acknowledged).toBe(true);
    expect((await enqueueViaTool(c, "x2")).acknowledged).toBe(true);
    const third = await enqueueViaTool(c, "x3");
    expect(third.acknowledged).toBe(false);
    expect(third.message).toMatch(/full/i);
  });
});

// ── set_goal_budget tool ────────────────────────────────────────────────

describe("goal mode — set_goal_budget tool", () => {
  async function setBudgetViaTool(
    c: GoalController,
    args: Record<string, number>,
  ): Promise<{ acknowledged: boolean; message: string }> {
    const tool = c.tools.find((t) => t.name === "set_goal_budget")!;
    const r = await tool.execute("tc", args, undefined, undefined, undefined as never);
    return JSON.parse((r as { content: { text: string }[] }).content[0].text);
  }

  it("sets the active goal's budget in base units (merging over existing)", async () => {
    const session = new MockSession();
    const controller = makeController(session);
    controller.startGoal({ objective: "X", budgetLimits: { turnBudget: 5 } });

    const out = await setBudgetViaTool(controller, {
      tokenBudget: 2_000_000_000,
      wallClockBudgetMs: 108_000_000,
    });
    expect(out.acknowledged).toBe(true);
    expect(controller.peekActive()?.budgetLimits).toEqual({
      turnBudget: 5, // preserved (merge, not replace)
      tokenBudget: 2_000_000_000,
      wallClockBudgetMs: 108_000_000,
    });
  });

  it("is a no-op with a clear message when no goal is active", async () => {
    const session = new MockSession();
    const controller = makeController(session);
    const out = await setBudgetViaTool(controller, { tokenBudget: 1000 });
    expect(out.acknowledged).toBe(false);
    expect(out.message).toMatch(/no active goal/i);
  });
});

// ── Recap capture (P6) ──────────────────────────────────────────────────

describe("goal mode — recap capture", () => {
  const recapOn: RecapConfig = { enabled: true, maxChars: 1500 };

  it("captures the turn's <recap> into the sidecar and fires goal.recap.updated", async () => {
    let controller!: GoalController;
    const events: { recap: string | null; goalId: string }[] = [];
    const session = new MockSession(async (_idx, s) => {
      s.emitTurnEnd({ totalTokens: 10 }, "<recap>State: working\nDone: started\nNext: finish</recap>");
      const tool = controller.tools.find((t) => t.name === "update_goal")!;
      await tool.execute("tc", { status: "complete" }, undefined, undefined, undefined as never);
    });
    controller = makeController(session, recapOn);
    controller.onRecapUpdated((e) => events.push(e));
    controller.startGoal({ objective: "X" });

    const result = await controller.runGoal();
    expect(result.stopReason).toBe("model_stop");
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].recap).toContain("State: working");
  });

  it("populates lastRecap on the active goal (sidecar) for a non-completing goal", async () => {
    const session = new MockSession((_idx, s) => {
      for (let i = 0; i < 20 && !s.aborted; i++) {
        s.emitTurnEnd({ totalTokens: 10 }, "<recap>State: midway</recap>");
      }
    });
    const controller = makeController(session, recapOn);
    controller.startGoal({ objective: "X", budgetLimits: { turnBudget: 1 } });
    await controller.runGoal(); // turn budget 1 → blocks at the boundary after 1 continuation turn
    expect(controller.peekActive()?.status).toBe("blocked");
    expect(controller.peekActive()?.lastRecap).toContain("State: midway");
  });

  it("a turn without a <recap> keeps the prior captured value", async () => {
    const session = new MockSession((_idx, s) => {
      for (let i = 0; i < 20 && !s.aborted; i++) {
        // first emit a recap, then emit turns with no recap block
        s.emitTurnEnd({ totalTokens: 10 }, i === 0 ? "<recap>State: first</recap>" : "no recap this turn");
      }
    });
    const controller = makeController(session, recapOn);
    controller.startGoal({ objective: "X", budgetLimits: { turnBudget: 3 } });
    await controller.runGoal();
    expect(controller.peekActive()?.lastRecap).toContain("State: first"); // retained
  });

  it("resets lastRecap on queued-goal promotion", () => {
    const session = new MockSession();
    const controller = makeController(session, recapOn);
    controller.startGoal({ objective: "A" });
    controller.store.setRecap("A's recap");
    expect(controller.peekActive()?.lastRecap).toBe("A's recap");

    controller.enqueue("B");
    controller.cancelAndPromote(); // drop A, promote B
    expect(controller.peekActive()?.objective).toBe("B");
    expect(controller.peekActive()?.lastRecap).toBeUndefined(); // fresh — reset
  });

  it("puts the recap instruction in the boundary message only when recap is enabled", async () => {
    const converge = (_idx: number, s: MockSession) => s.emitTurnEnd({ totalTokens: 10 });

    const onSession = new MockSession(converge, "recap-on");
    const on = makeController(onSession, recapOn);
    on.startGoal({ objective: "X", budgetLimits: { turnBudget: 1 } });
    await on.runGoal();
    expect(onSession.promptMessages[0]).toContain("<recap>");

    const offSession = new MockSession(converge, "recap-off");
    const off = makeController(offSession); // recap off
    off.startGoal({ objective: "X", budgetLimits: { turnBudget: 1 } });
    await off.runGoal();
    expect(offSession.promptMessages[0]).not.toContain("<recap>");
  });
});

// ── Boundary reminder (replaces the old per-step injector) ───────────────────

describe("goal reminder — buildGoalReminder", () => {
  const base: GoalState = {
    goalId: "g",
    objective: "characterize the dot",
    completionCriterion: "plot saved",
    status: "active",
    turnsUsed: 1,
    tokensUsed: 10,
    wallClockMs: 0,
    budgetLimits: { turnBudget: 5 },
  };

  it("wraps the objective as untrusted data and names update_goal", () => {
    const r = buildGoalReminder(base, 0, 0, false);
    expect(r).toContain("<untrusted_objective>");
    expect(r).toContain("characterize the dot");
    expect(r).toContain("plot saved");
    expect(r).toContain("update_goal");
  });

  it("includes the recap instruction only when recap is enabled", () => {
    expect(buildGoalReminder(base, 0, 0, true)).toContain("<recap>");
    expect(buildGoalReminder(base, 0, 0, false)).not.toContain("<recap>");
  });
});

describe("goal mode — reminder rides the continuation boundary (once per turn)", () => {
  it("turn 1 = objective + reminder; later turns = continuation directive + reminder", async () => {
    // Converge each turn without completing; turn budget 2 → two boundary turns.
    const session = new MockSession((_idx, s) => s.emitTurnEnd({ totalTokens: 10 }));
    const controller = makeController(session);
    controller.startGoal({ objective: "sweep the gate", budgetLimits: { turnBudget: 2 } });
    await controller.runGoal();

    expect(session.promptMessages).toHaveLength(2); // one message per continuation turn
    // turn 1: objective leads, reminder appended (objective restated as data)
    expect(session.promptMessages[0]).toContain("sweep the gate");
    expect(session.promptMessages[0]).toContain("<untrusted_objective>");
    // turn 2: continuation directive leads, reminder appended again
    expect(session.promptMessages[1]).toContain("Continue working toward the goal");
    expect(session.promptMessages[1]).toContain("<untrusted_objective>");
  });
});
