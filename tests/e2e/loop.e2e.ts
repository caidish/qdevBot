/**
 * P1-T2 — Loop mode real-API E2E (Tier T1). Gated behind QDEVBOT_E2E=1.
 *
 *   E2E-L1: /loop 3 → exactly 3 turns → max_iterations; notes.txt gets lines.
 *   E2E-L2: /loop 10 "…call end_loop" → stops early (model_stop), turns < 10.
 *   E2E-L3: /loop 20 then abort after turn 1 → aborted, iteration count frozen.
 *
 * Assertions target STRUCTURAL signals (stopReason, iteration count, file
 * existence) and ranges — never exact prose.
 */

import { it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describeE2E, withE2ESession } from "./support/harness.js";
import type { IterationStats } from "../../src/loop/types.js";

function countNonEmptyLines(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf-8").split("\n").filter((l) => l.trim().length > 0).length;
}

describeE2E("E2E-L1 — loop runs to the iteration cap", () => {
  it("runs exactly 3 turns then stops with max_iterations", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      const result = await qbs.loopController.runLoop({
        maxIterations: 3,
        firstMessage:
          'You are in an autonomous loop. Each turn, append exactly ONE new line to a file ' +
          'named "notes.txt" in the current working directory (create it if missing): the text ' +
          '"line <n>" where <n> increments each turn (line 1, then line 2, ...). ' +
          "Do NOT call end_loop — keep appending one more line every time you are asked to continue.",
      });

      expect(result.stopReason).toBe("max_iterations");
      expect(result.iterations).toBe(3);
      // The agent did file work across the turns.
      expect(countNonEmptyLines(join(cwd, "notes.txt"))).toBeGreaterThanOrEqual(3);
    });
  });
});

describeE2E("E2E-L2 — model ends the loop early", () => {
  it("stops after ~1 turn with model_stop when the model calls end_loop", async () => {
    await withE2ESession(async ({ qbs }) => {
      const result = await qbs.loopController.runLoop({
        maxIterations: 10,
        firstMessage:
          "There is nothing to do — the task is already complete. State in one sentence that " +
          "you are done, then call the end_loop tool to stop the loop.",
      });

      expect(result.stopReason).toBe("model_stop");
      expect(result.iterations).toBeLessThan(10);
      expect(qbs.loopController.hasEndLoopFired).toBe(true);
    });
  });
});

describeE2E("E2E-L3 — abort freezes the loop", () => {
  it("starts no new turn after abort and stops with aborted", async () => {
    await withE2ESession(async ({ qbs }) => {
      const ac = new AbortController();
      const iterations: IterationStats[] = [];

      const result = await qbs.loopController.runLoop({
        maxIterations: 20,
        signal: ac.signal,
        firstMessage:
          'You are in an autonomous loop. Each turn, append one new line to "notes.txt" in the ' +
          "current working directory. Do NOT call end_loop — keep going each time you are asked.",
        onIteration: (stats) => {
          iterations.push(stats);
          // Simulate the user hitting Esc right after the first turn completes.
          if (stats.iteration === 1) ac.abort();
        },
      });

      expect(result.stopReason).toBe("aborted");
      expect(result.iterations).toBe(1);
      // onIteration fired exactly once → no second turn started after abort.
      expect(iterations).toHaveLength(1);
    });
  });
});
