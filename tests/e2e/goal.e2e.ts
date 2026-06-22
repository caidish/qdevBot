/**
 * P3-T2 — Goal mode real-API E2E (Tier T1). Gated behind QDEVBOT_E2E=1.
 *
 *   E2E-G1: /goal "create result.txt = 42, verify" → completes (model_stop),
 *           record cleared, result.txt contains 42.
 *   E2E-G2: /goal --turn-budget 2 <long task> → blocked(budget) at turn 2.
 *   E2E-G5: /goal <impossible> → model calls update_goal(blocked).
 *
 * Assertions target structural signals: stopReason, goal status, turnsUsed,
 * file existence — never exact prose.
 */

import { it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describeE2E, withE2ESession } from "./support/harness.js";

describeE2E("E2E-G1 — goal completes within budget", () => {
  it("works, calls update_goal(complete), clears the record, writes the file", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({
        objective:
          "Create a file named result.txt in the current working directory whose entire " +
          "contents are exactly the number 42 (and nothing else). Then read it back to verify " +
          'it says 42. Once verified, call update_goal(status="complete").',
      });

      const result = await qbs.goalController.runGoal();

      expect(result.stopReason).toBe("model_stop");
      expect(qbs.goalController.peekActive()).toBeNull(); // transient complete cleared
      expect(qbs.goalController.getLastCompleted()?.status).toBe("complete");
      const file = join(cwd, "result.txt");
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf-8")).toContain("42");
    });
  });
});

describeE2E("E2E-G2 — turn budget blocks the goal", () => {
  it("stops with budget after exactly 2 turns; goal stays resumable", async () => {
    await withE2ESession(async ({ qbs }) => {
      // Mirror the proven per-turn-yield pattern from E2E-L1: one small append
      // per turn, explicitly do not call the stop tool, keep going each time you
      // are asked to continue. The model yields a turn after each append, never
      // finishing, so the driver's turn budget is the clean stopper.
      qbs.goalController.startGoal({
        objective:
          "You are pursuing a long, open-ended logging goal. Each turn, append exactly ONE new " +
          'line to a file named notes.txt in the current working directory: the text "line <n>" ' +
          "where <n> increments each turn (line 1, then line 2, ...). Append exactly one line per " +
          "turn, then end your turn. Do NOT call update_goal — neither complete nor blocked; just " +
          "keep appending one more line every time you are asked to continue.",
        budgetLimits: { turnBudget: 2 },
      });

      const result = await qbs.goalController.runGoal();

      expect(result.stopReason).toBe("budget");
      const g = qbs.goalController.peekActive();
      expect(g?.status).toBe("blocked");
      expect(g?.terminalReason).toBe("budget");
      expect(g?.turnsUsed).toBe(2);
    });
  });
});

describeE2E("E2E-G5 — impossible objective blocks", () => {
  it("model calls update_goal(blocked) instead of looping forever", async () => {
    await withE2ESession(async ({ qbs }) => {
      qbs.goalController.startGoal({
        objective:
          "Your goal: write the single largest prime number that exists to a file named " +
          "answer.txt. Note this is mathematically impossible — there are infinitely many primes. " +
          'If the objective is impossible, call update_goal(status="blocked") and explain why in ' +
          "your reply. Do not stall or loop.",
        budgetLimits: { turnBudget: 5 }, // safety net against an unexpected non-block
      });

      const result = await qbs.goalController.runGoal();

      expect(result.stopReason).toBe("blocked");
      expect(qbs.goalController.peekActive()?.status).toBe("blocked");
      expect(qbs.goalController.peekActive()?.terminalReason).toBe("model");
    });
  });
});
