/**
 * P7-T1 — TUI command parsing + status-box rendering.
 *   - parseLoopCommand / parseGoalCommand cover the documented commands.
 *   - formatGoalStatus renders goal / queue / recap, shown via SystemMessage (ink).
 */

import { describe, it, expect, afterEach } from "vitest";
import React from "react";
import { render, cleanup } from "ink-testing-library";
import stripAnsi from "strip-ansi";
import { parseLoopCommand, parseGoalCommand, formatGoalStatus } from "../src/tui/mode-commands.js";
import { matchCommands } from "../src/tui/commands.js";
import { SystemMessage } from "../src/tui/components/SystemMessage.js";
import type { GoalState, PendingGoal } from "../src/goal/store.js";

afterEach(() => cleanup());

describe("parseLoopCommand", () => {
  it("parses /loop N <prompt>", () => {
    expect(parseLoopCommand("/loop 3 append a line")).toEqual({ maxIterations: 3, message: "append a line" });
  });
  it("parses /loop <prompt> without N", () => {
    expect(parseLoopCommand("/loop do the thing")).toEqual({ message: "do the thing" });
  });
  it("returns null for non-loop text", () => {
    expect(parseLoopCommand("/goal x")).toBeNull();
    expect(parseLoopCommand("hello")).toBeNull();
  });
});

describe("parseGoalCommand", () => {
  it("parses bare status / explicit subcommands", () => {
    expect(parseGoalCommand("/goal")).toEqual({ kind: "status" });
    expect(parseGoalCommand("/goal status")).toEqual({ kind: "status" });
    expect(parseGoalCommand("/goal pause")).toEqual({ kind: "pause" });
    expect(parseGoalCommand("/goal resume")).toEqual({ kind: "resume" });
    expect(parseGoalCommand("/goal cancel")).toEqual({ kind: "cancel" });
    expect(parseGoalCommand("/goal skip")).toEqual({ kind: "skip" });
  });

  it("parses start with and without --turn-budget", () => {
    expect(parseGoalCommand("/goal start do X")).toEqual({ kind: "start", objective: "do X", turnBudget: undefined });
    expect(parseGoalCommand("/goal do X")).toEqual({ kind: "start", objective: "do X", turnBudget: undefined });
    expect(parseGoalCommand("/goal start build it --turn-budget 5")).toEqual({
      kind: "start",
      objective: "build it",
      turnBudget: 5,
    });
  });

  it("captures the budget request verbatim (the model parses the units)", () => {
    expect(parseGoalCommand("/goal budget --turn-budget 4 --token-budget 1000")).toEqual({
      kind: "budget",
      request: "--turn-budget 4 --token-budget 1000",
    });
    expect(parseGoalCommand("/goal budget 100 turns, 2B tokens, 30h")).toEqual({
      kind: "budget",
      request: "100 turns, 2B tokens, 30h",
    });
    expect(parseGoalCommand("/goal budget")).toEqual({ kind: "budget", request: "" });
  });

  it("parses queue subcommands", () => {
    expect(parseGoalCommand("/goal queue")).toEqual({ kind: "queue-list" });
    expect(parseGoalCommand("/goal queue list")).toEqual({ kind: "queue-list" });
    expect(parseGoalCommand("/goal queue add do Y")).toEqual({ kind: "queue-add", objective: "do Y" });
    expect(parseGoalCommand("/goal queue rm g-2")).toEqual({ kind: "queue-remove", id: "g-2" });
    expect(parseGoalCommand("/goal queue mv g-2 down")).toEqual({ kind: "queue-move", id: "g-2", direction: "down" });
    expect(parseGoalCommand("/goal queue mv g-2")).toEqual({ kind: "queue-move", id: "g-2", direction: "up" });
    expect(parseGoalCommand("/goal queue clear")).toEqual({ kind: "queue-clear" });
  });

  it("returns null for non-goal text", () => {
    expect(parseGoalCommand("/loop x")).toBeNull();
    expect(parseGoalCommand("plain text")).toBeNull();
  });
});

describe("command registration", () => {
  it("/loop and /goal are registered for completion", () => {
    expect(matchCommands("/loop")).toContain("/loop");
    expect(matchCommands("/goal")).toContain("/goal");
    expect(matchCommands("/")).toEqual(expect.arrayContaining(["/loop", "/goal"]));
  });
});

describe("formatGoalStatus", () => {
  const active: GoalState = {
    goalId: "g-1",
    objective: "characterize the dot",
    status: "active",
    turnsUsed: 2,
    tokensUsed: 1200,
    wallClockMs: 5000,
    budgetLimits: { turnBudget: 10 },
    lastRecap: "State: midway\nNext: sweep gate",
  };
  const queue: PendingGoal[] = [
    { id: "g-2", objective: "second dot", createdAt: "t", updatedAt: "t" },
  ];

  it("renders goal, queue, and recap", () => {
    const text = formatGoalStatus({ active, queue });
    expect(text).toContain("characterize the dot");
    expect(text).toContain("active");
    expect(text).toContain("turn 2/10");
    expect(text).toContain("State: midway"); // recap
    expect(text).toContain("Queue (1)");
    expect(text).toContain("second dot");
  });

  it("handles no active goal and empty queue", () => {
    const text = formatGoalStatus({ active: null, queue: [] });
    expect(text).toContain("No active goal");
    expect(text).toContain("Queue (0)");
  });

  it("always shows the command reference (usage hint, like /model)", () => {
    // With and without an active goal, the status box ends with the command list.
    for (const view of [{ active, queue }, { active: null, queue: [] }]) {
      const text = formatGoalStatus(view);
      expect(text).toContain("### Commands");
      expect(text).toContain("/goal budget");
      expect(text).toContain("2B tokens"); // free-form unit example
      expect(text).toContain("/goal queue");
    }
  });
});

describe("status box renders in the TUI (ink)", () => {
  it("SystemMessage shows the formatted goal status", () => {
    const active: GoalState = {
      goalId: "g-1",
      objective: "sweep the gate",
      status: "active",
      turnsUsed: 1,
      tokensUsed: 50,
      wallClockMs: 1000,
      budgetLimits: {},
      lastRecap: "State: started",
    };
    const queue: PendingGoal[] = [{ id: "g-2", objective: "next dot", createdAt: "t", updatedAt: "t" }];
    const text = formatGoalStatus({ active, queue });

    const { lastFrame } = render(React.createElement(SystemMessage, { text }));
    const out = stripAnsi(lastFrame()!);
    expect(out).toContain("sweep the gate");
    expect(out).toContain("next dot");
    expect(out).toMatch(/recap/i);
  });
});
