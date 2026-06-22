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
import type { GoalConfig, LoopConfig } from "../src/config.js";

// ── Mock session ────────────────────────────────────────────────────────

class MockSession {
  readonly sessionId = "goal-sess";
  messages: AgentMessage[] = [];
  promptCount = 0;
  lastText = "";
  contextTokens = 0;
  aborted = false;
  private listeners = new Set<(e: unknown) => void>();
  constructor(private onPrompt?: (idx: number, s: MockSession) => void | Promise<void>) {}
  subscribe(l: (e: unknown) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emitTurnEnd(usage: { input?: number; output?: number; totalTokens?: number } = {}): void {
    for (const l of this.listeners) l({ type: "turn_end", message: { role: "assistant", usage }, toolResults: [] });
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

function makeController(session: MockSession): GoalController {
  const c = new GoalController({
    goalConfig,
    loopConfig,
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
