/**
 * P3-T1 — Goal mode integration (mocked session):
 *   - update_goal(complete) stops the driver (model_stop) and clears the record.
 *   - update_goal(blocked) stops with blocked.
 *   - turn budget reached → driver stops with budget + goal markBlocked('budget').
 *   - GoalInjector emits the <untrusted_objective> reminder only while active.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AgentSession } from "@mariozechner/pi-coding-agent";
import { GoalController } from "../src/goal/controller.js";
import type { GoalConfig, LoopConfig, RecapConfig } from "../src/config.js";

// ── Mock session ────────────────────────────────────────────────────────

class MockSession {
  messages: AgentMessage[] = [];
  promptCount = 0;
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
  async prompt(): Promise<void> {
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
  it("aborts mid-prompt and marks blocked once the turn budget is reached", async () => {
    // Simulate a single prompt() that runs many internal turns (the real risk:
    // the model never converges). The budget guard must abort mid-prompt.
    const session = new MockSession((_idx, s) => {
      for (let i = 0; i < 20 && !s.aborted; i++) {
        s.emitTurnEnd({ output: 5, totalTokens: 100 });
      }
    });
    const controller = makeController(session);
    controller.startGoal({ objective: "needs many turns", budgetLimits: { turnBudget: 2 } });

    const result = await controller.runGoal();
    expect(result.stopReason).toBe("budget");
    const g = controller.peekActive();
    expect(g?.status).toBe("blocked");
    expect(g?.terminalReason).toBe("budget");
    expect(g?.turnsUsed).toBe(2); // exactly the budget — guard stops counting after
    expect(session.aborted).toBe(true);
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
    await controller.runGoal(); // budget-blocks after 1 internal turn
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

  it("injector includes the recap instruction only when recap is enabled", () => {
    const onSession = new MockSession(undefined, "recap-on");
    const on = makeController(onSession, recapOn);
    on.startGoal({ objective: "X" });
    const onText = (on.createInjector()([{ role: "user", content: [{ type: "text", text: "hi" }] } as unknown as AgentMessage])
      .pop() as unknown as { content: { text: string }[] }).content[0].text;
    expect(onText).toContain("<recap>");

    const offSession = new MockSession(undefined, "recap-off");
    const off = makeController(offSession); // recap off
    off.startGoal({ objective: "X" });
    const offText = (off.createInjector()([{ role: "user", content: [{ type: "text", text: "hi" }] } as unknown as AgentMessage])
      .pop() as unknown as { content: { text: string }[] }).content[0].text;
    expect(offText).not.toContain("<recap>");
  });
});

// ── Injector ────────────────────────────────────────────────────────────

describe("goal mode — GoalInjector", () => {
  it("appends an <untrusted_objective> reminder while a goal is active", () => {
    const session = new MockSession();
    const controller = makeController(session);
    controller.startGoal({ objective: "characterize the dot", completionCriterion: "plot saved" });
    const inject = controller.createInjector();

    const base: AgentMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] } as unknown as AgentMessage];
    const out = inject(base);
    expect(out.length).toBe(base.length + 1);
    const text = (out[out.length - 1] as unknown as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("<untrusted_objective>");
    expect(text).toContain("characterize the dot");
    expect(text).toContain("plot saved");
    expect(text).toContain("update_goal");
  });

  it("is a no-op when no goal is active", () => {
    const session = new MockSession();
    const controller = makeController(session);
    const inject = controller.createInjector();
    const base: AgentMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] } as unknown as AgentMessage];
    expect(inject(base)).toBe(base);
  });

  it("stops injecting once the goal leaves active (e.g. blocked)", async () => {
    const session = new MockSession((_idx, s) => {
      for (let i = 0; i < 20 && !s.aborted; i++) s.emitTurnEnd({ totalTokens: 50 });
    });
    const controller = makeController(session);
    controller.startGoal({ objective: "X", budgetLimits: { turnBudget: 1 } });
    const inject = controller.createInjector();
    await controller.runGoal(); // turn budget 1 → blocked after 1 internal turn
    expect(controller.peekActive()?.status).toBe("blocked");
    const base: AgentMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] } as unknown as AgentMessage];
    expect(inject(base)).toBe(base); // blocked → no reminder
  });
});
