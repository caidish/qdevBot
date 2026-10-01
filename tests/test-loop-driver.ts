/**
 * P1-T1 — ContinuationDriver + bare-loop policy unit tests (mocked session).
 *
 * Covers: iteration cap → max_iterations; early end_loop → model_stop; abort
 * (pre-run and mid-turn) → aborted; usage aggregation from turn_end; hard-cap
 * backstop; doom-loop detection → blocked; prompt error → error.
 */

import { describe, it, expect } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { ContinuationDriver } from "../src/loop/driver.js";
import {
  LoopController,
  buildLoopShouldContinue,
  detectDoomLoop,
  LOOP_CONTINUATION_PROMPT,
} from "../src/loop/controller.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";
import type { ShouldContinueResult } from "../src/loop/types.js";

// ── Mock AgentSession ───────────────────────────────────────────────────

interface PromptHook {
  (text: string, idx: number, session: MockSession): void | Promise<void>;
}

class MockSession {
  messages: AgentMessage[] = [];
  promptCount = 0;
  aborted = false;
  lastText = "";
  contextTokens = 0;
  private listeners = new Set<(e: unknown) => void>();
  constructor(private onPrompt?: PromptHook) {}

  subscribe(listener: (e: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: unknown): void {
    for (const l of this.listeners) l(event);
  }
  emitTurnEnd(usage: { input?: number; output?: number; totalTokens?: number }): void {
    this.emit({ type: "turn_end", message: { role: "assistant", usage }, toolResults: [] });
  }
  async prompt(text: string): Promise<void> {
    const idx = this.promptCount++;
    await this.onPrompt?.(text, idx, this);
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
const alwaysContinue = (): ShouldContinueResult => ({ continue: true });

// ── Driver: stop conditions ─────────────────────────────────────────────

describe("ContinuationDriver — stop conditions", () => {
  it("stops at the iteration cap with max_iterations", async () => {
    const session = new MockSession();
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: alwaysContinue,
      maxIterations: 3,
      hardCap: 50,
    });
    expect(result.stopReason).toBe("max_iterations");
    expect(result.iterations).toBe(3);
    expect(session.promptCount).toBe(3);
  });

  it("sends firstMessage on iteration 0 then the continuation message", async () => {
    const seen: string[] = [];
    const session = new MockSession((text) => { seen.push(text); });
    await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "FIRST",
      buildContinuation: (i) => `CONT-${i}`,
      shouldContinue: alwaysContinue,
      maxIterations: 3,
      hardCap: 50,
    });
    expect(seen).toEqual(["FIRST", "CONT-1", "CONT-2"]);
  });

  it("stops early with model_stop when the policy says so", async () => {
    const session = new MockSession();
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: ({ iteration }) =>
        iteration >= 1 ? { continue: false, reason: "model_stop" } : { continue: true },
      maxIterations: 10,
      hardCap: 50,
    });
    expect(result.stopReason).toBe("model_stop");
    expect(result.iterations).toBe(1);
    expect(session.promptCount).toBe(1);
  });

  it("hard-cap backstop trips before the (larger) iteration cap", async () => {
    const session = new MockSession();
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: alwaysContinue,
      maxIterations: 100,
      hardCap: 2,
    });
    expect(result.stopReason).toBe("hard_cap");
    expect(result.iterations).toBe(2);
  });

  it("returns error when prompt() throws", async () => {
    const session = new MockSession((_t, idx) => {
      if (idx === 0) throw new Error("provider boom");
    });
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: alwaysContinue,
      maxIterations: 5,
      hardCap: 50,
    });
    expect(result.stopReason).toBe("error");
    expect(result.iterations).toBe(1);
  });
});

// ── Driver: abort ───────────────────────────────────────────────────────

describe("ContinuationDriver — abort", () => {
  it("returns aborted immediately when the signal is already aborted", async () => {
    const session = new MockSession();
    const ac = new AbortController();
    ac.abort();
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      signal: ac.signal,
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: alwaysContinue,
      maxIterations: 5,
      hardCap: 50,
    });
    expect(result.stopReason).toBe("aborted");
    expect(result.iterations).toBe(0);
    expect(session.promptCount).toBe(0);
  });

  it("aborts mid-turn and starts no further turn (frozen count)", async () => {
    const ac = new AbortController();
    const session = new MockSession((_t, idx) => {
      if (idx === 0) ac.abort(); // user hits Esc during the first turn
    });
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      signal: ac.signal,
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: alwaysContinue,
      maxIterations: 20,
      hardCap: 50,
    });
    expect(result.stopReason).toBe("aborted");
    expect(result.iterations).toBe(1);
    expect(session.promptCount).toBe(1);
    expect(session.aborted).toBe(true);
  });
});

// ── Driver: accounting ──────────────────────────────────────────────────

describe("ContinuationDriver — usage aggregation", () => {
  it("sums output tokens across turn_end events and tracks context total", async () => {
    const session = new MockSession((_t, _idx, s) => {
      s.emitTurnEnd({ input: 100, output: 20, totalTokens: 120 });
      s.contextTokens = 120 * (s.promptCount); // grows with iterations
    });
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "go",
      buildContinuation: () => "continue",
      shouldContinue: alwaysContinue,
      maxIterations: 3,
      hardCap: 50,
    });
    expect(result.usage.outputTokens).toBe(60); // 20 * 3 turns
    expect(result.usage.turns).toBe(3);
    expect(result.usage.totalTokens).toBe(360); // last contextTokens
    expect(result.usage.wallClockMs).toBeGreaterThanOrEqual(0);
  });
});

// ── Doom-loop detection as a stop signal ────────────────────────────────

function toolCall(id: string, name = "bash", args: unknown = { cmd: "ls" }): AgentMessage {
  return { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } as unknown as AgentMessage;
}
function toolResult(id: string, isError: boolean): AgentMessage {
  return {
    role: "toolResult", toolCallId: id, toolName: "bash",
    content: [{ type: "text", text: isError ? "error" : "ok" }], isError,
  } as unknown as AgentMessage;
}

describe("detectDoomLoop", () => {
  it("fires on a repeated, error-correlated tool-call pattern", () => {
    const messages = [
      toolCall("c1"), toolResult("c1", true),
      toolCall("c2"), toolResult("c2", true),
      toolCall("c3"), toolResult("c3", true),
    ];
    expect(detectDoomLoop(messages, DEFAULT_HOOKS.doomLoop)).toBe(true);
  });

  it("does NOT fire when the repeated calls succeeded (error-correlation guard)", () => {
    const messages = [
      toolCall("c1"), toolResult("c1", false),
      toolCall("c2"), toolResult("c2", false),
      toolCall("c3"), toolResult("c3", false),
    ];
    expect(detectDoomLoop(messages, DEFAULT_HOOKS.doomLoop)).toBe(false);
  });

  it("does NOT fire when disabled", () => {
    const messages = [
      toolCall("c1"), toolResult("c1", true),
      toolCall("c2"), toolResult("c2", true),
      toolCall("c3"), toolResult("c3", true),
    ];
    expect(detectDoomLoop(messages, { ...DEFAULT_HOOKS.doomLoop, enabled: false })).toBe(false);
  });
});

describe("buildLoopShouldContinue", () => {
  it("returns model_stop when end_loop fired", () => {
    const session = new MockSession();
    const should = buildLoopShouldContinue({
      session: asSession(session),
      hasEndLoopFired: () => true,
    });
    expect(should({ iteration: 1, usage: { turns: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, wallClockMs: 0 }, lastText: "" }))
      .toEqual({ continue: false, reason: "model_stop" });
  });

  it("returns blocked on a doom loop", () => {
    const session = new MockSession();
    session.messages = [
      toolCall("c1"), toolResult("c1", true),
      toolCall("c2"), toolResult("c2", true),
      toolCall("c3"), toolResult("c3", true),
    ];
    const should = buildLoopShouldContinue({
      session: asSession(session),
      hasEndLoopFired: () => false,
      doomLoop: DEFAULT_HOOKS.doomLoop,
    });
    expect(should({ iteration: 3, usage: { turns: 3, inputTokens: 0, outputTokens: 0, totalTokens: 0, wallClockMs: 0 }, lastText: "" }))
      .toEqual({ continue: false, reason: "blocked" });
  });

  it("continues when neither end_loop nor doom-loop", () => {
    const session = new MockSession();
    const should = buildLoopShouldContinue({
      session: asSession(session),
      hasEndLoopFired: () => false,
      doomLoop: DEFAULT_HOOKS.doomLoop,
    });
    expect(should({ iteration: 1, usage: { turns: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, wallClockMs: 0 }, lastText: "" }))
      .toEqual({ continue: true });
  });
});

// ── LoopController integration ──────────────────────────────────────────

describe("LoopController", () => {
  it("throws if runLoop is called before a session is attached", async () => {
    const c = new LoopController({ loopConfig: { maxIterationsDefault: 10, hardCap: 50 } });
    await expect(c.runLoop({ firstMessage: "go" })).rejects.toThrow(/no session attached/);
  });

  it("runs to the iteration cap and uses the loop continuation prompt", async () => {
    const seen: string[] = [];
    const session = new MockSession((text) => { seen.push(text); });
    const c = new LoopController({ loopConfig: { maxIterationsDefault: 2, hardCap: 50 } });
    c.attachSession(asSession(session));
    const result = await c.runLoop({ firstMessage: "do the thing" });
    expect(result.stopReason).toBe("max_iterations");
    expect(result.iterations).toBe(2);
    expect(seen[0]).toBe("do the thing");
    expect(seen[1]).toBe(LOOP_CONTINUATION_PROMPT);
  });

  it("stops with model_stop when the model calls the end_loop tool", async () => {
    const c = new LoopController({ loopConfig: { maxIterationsDefault: 10, hardCap: 50 } });
    const endLoopTool = c.tools.find((t) => t.name === "end_loop")!;
    const session = new MockSession(async (_t, idx) => {
      if (idx === 0) await endLoopTool.execute("tc-1", {}, undefined, undefined, undefined as never);
    });
    c.attachSession(asSession(session));
    const result = await c.runLoop({ firstMessage: "trivially done" });
    expect(result.stopReason).toBe("model_stop");
    expect(result.iterations).toBe(1);
    expect(c.hasEndLoopFired).toBe(true);
  });

  it("resets the end_loop flag at the start of each run", async () => {
    const c = new LoopController({ loopConfig: { maxIterationsDefault: 1, hardCap: 50 } });
    const endLoopTool = c.tools.find((t) => t.name === "end_loop")!;
    await endLoopTool.execute("tc-0", {}, undefined, undefined, undefined as never); // fire before any run
    const session = new MockSession();
    c.attachSession(asSession(session));
    const result = await c.runLoop({ firstMessage: "go" });
    // Flag was reset, so the run stops on the cap, not a stale model_stop.
    expect(result.stopReason).toBe("max_iterations");
  });
});
