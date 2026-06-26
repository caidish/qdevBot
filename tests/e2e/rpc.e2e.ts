/**
 * P7-T2 — Surfaces over real JSON-RPC (Tier T1, canonical headless path).
 * Gated behind QDEVBOT_E2E=1. Drives startRPCServer in-process and asserts on
 * results + the event stream, covering each mode (loop / goal / queue / recap).
 */

import { it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describeE2E } from "./support/harness.js";
import { withRpc } from "./support/rpc-harness.js";

const completeTask = (file: string, content: string): string =>
  `Create a file named ${file} in the current working directory containing exactly ${content}, ` +
  `then call update_goal(status="complete").`;

describeE2E("RPC — loop mode", () => {
  it("loop.run stops at max_iterations and reports stats", async () => {
    await withRpc(async (c) => {
      const result = await c.call("loop.run", {
        message:
          "You are in an autonomous loop. Each turn append one line to notes.txt in the current " +
          "directory. Do NOT call end_loop — keep appending each time you are asked to continue.",
        maxIterations: 3,
      });
      expect(result.stopReason).toBe("max_iterations");
      expect(result.iterations).toBe(3);
      expect(c.eventsByMethod("loop.iteration").length).toBe(3);
    });
  });
});

describeE2E("RPC — goal mode", () => {
  it("goal.start + goal.run completes, clears the record, emits events", async () => {
    await withRpc(async (c) => {
      await c.call("goal.start", { objective: completeTask("rpc_goal.txt", "RPC") });
      const result = await c.call("goal.run");

      expect(result.active).toBeNull(); // completed → cleared
      expect(result.lastCompleted?.status).toBe("complete");
      expect(readFileSync(join(c.cwd, "rpc_goal.txt"), "utf-8")).toContain("RPC");
      expect(c.eventsByMethod("goal.updated").length).toBeGreaterThan(0);
      expect(c.eventsByMethod("goal.recap.updated").length).toBeGreaterThan(0);
    });
  });

  it("goal.run with a turn budget blocks and stays resumable", async () => {
    await withRpc(async (c) => {
      await c.call("goal.start", {
        // Framed so the model neither completes nor self-blocks within the
        // budget — the driver's boundary turn-budget is the stopper. See E2E-G2.
        objective:
          "This is a deliberately open-ended logging exercise that runs under a turn budget. " +
          'Each turn append exactly ONE new line "line <n>" to notes.txt (incrementing), then ' +
          "END YOUR TURN. This task is NOT impossible and is NOT complete — it is simply meant to " +
          "continue one line at a time. You MUST NOT call update_goal for any reason (not complete, " +
          "not blocked, not paused): the system automatically stops you when the turn budget is " +
          "reached, and that automatic stop is the intended, correct outcome. Keep appending one " +
          "more line every time you are asked to continue.",
        turnBudget: 2,
      });
      const result = await c.call("goal.run");
      expect(result.results[result.results.length - 1].stopReason).toBe("budget");
      expect(result.active.status).toBe("blocked");
      expect(result.active.turnsUsed).toBe(2);
    });
  });
});

describeE2E("RPC — goal queue", () => {
  it("goal.queue.add then goal.run drains the queue; emits goal.queue.updated", async () => {
    await withRpc(async (c) => {
      await c.call("goal.start", { objective: completeTask("rpc_a.txt", "AAA") });
      await c.call("goal.queue.add", { objective: completeTask("rpc_b.txt", "BBB") });
      const result = await c.call("goal.run");

      expect(result.results.length).toBe(2);
      expect(result.active).toBeNull();
      const status = await c.call("goal.status");
      expect(status.queue).toEqual([]);
      expect(existsSync(join(c.cwd, "rpc_a.txt"))).toBe(true);
      expect(readFileSync(join(c.cwd, "rpc_b.txt"), "utf-8")).toContain("BBB");
      expect(c.eventsByMethod("goal.queue.updated").length).toBeGreaterThan(0);
    });
  });
});

describeE2E("RPC — prompt mode=goal", () => {
  it("the prompt mode param drives a goal to completion", async () => {
    await withRpc(async (c) => {
      const result = await c.call("prompt", {
        message: completeTask("rpc_mode.txt", "MODE"),
        mode: "goal",
      });
      expect(result.status).toBe("completed");
      expect(result.active).toBeNull();
      expect(readFileSync(join(c.cwd, "rpc_mode.txt"), "utf-8")).toContain("MODE");
    });
  });
});
