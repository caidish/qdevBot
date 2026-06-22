/**
 * P5-T2 — Goal queue real-API E2E (Tier T1). Gated behind QDEVBOT_E2E=1.
 *
 *   E2E-Q1: A completes → B auto-promoted → drained (FIFO), queue empty.
 *   E2E-Q2: A (tiny budget) blocks → B NOT promoted (parked); /goal skip → B promoted.
 *   E2E-Q3: A active, B queued → /goal cancel → B advances.
 *   E2E-Q4: model calls enqueue_goal → follow-up runs after current completes.
 *
 * The spawn-cap refusal boundary is covered deterministically in unit tests
 * (test-goal-mode "enqueue_goal spawn cap").
 */

import { it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describeE2E, withE2ESession } from "./support/harness.js";

const completeTask = (file: string, content: string): string =>
  `Create a file named ${file} in the current working directory containing exactly ${content}, ` +
  `then call update_goal(status="complete").`;

describeE2E("E2E-Q1 — complete auto-promotes and drains the queue", () => {
  it("A completes → B promoted and completed → queue empty (one run)", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({ objective: completeTask("qa.txt", "AAA") });
      qbs.goalController.enqueue(completeTask("qb.txt", "BBB"));

      const results = await qbs.goalController.drive();

      expect(results.length).toBe(2);
      expect(results.every((r) => r.stopReason === "model_stop")).toBe(true);
      expect(qbs.goalController.listQueue().queue).toEqual([]);
      expect(qbs.goalController.peekActive()).toBeNull();
      expect(readFileSync(join(cwd, "qa.txt"), "utf-8")).toContain("AAA");
      expect(readFileSync(join(cwd, "qb.txt"), "utf-8")).toContain("BBB");
    });
  });
});

describeE2E("E2E-Q2 — blocked parks the queue; skip promotes next", () => {
  it("A blocks (budget) → B parked → skip → B promoted and completes", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({
        objective:
          "You are pursuing a long, open-ended logging goal. Each turn, append exactly ONE new " +
          'line "line <n>" to notes.txt (incrementing). One line per turn, then end your turn. ' +
          "Do NOT call update_goal — just keep appending each time you are asked to continue.",
        budgetLimits: { turnBudget: 2 },
      });
      qbs.goalController.enqueue(completeTask("promoted.txt", "PROMOTED"));

      const results = await qbs.goalController.drive();
      expect(results).toHaveLength(1);
      expect(results[0].stopReason).toBe("budget");
      expect(qbs.goalController.peekActive()?.status).toBe("blocked");
      expect(qbs.goalController.listQueue().queue).toHaveLength(1); // B not auto-promoted

      const promoted = qbs.goalController.skip();
      expect(promoted).not.toBeNull();
      expect(qbs.goalController.peekActive()?.status).toBe("active");

      await qbs.goalController.drive(); // finish B
      expect(qbs.goalController.peekActive()).toBeNull();
      expect(readFileSync(join(cwd, "promoted.txt"), "utf-8")).toContain("PROMOTED");
    });
  });
});

describeE2E("E2E-Q3 — cancel advances to the next goal", () => {
  it("cancel drops the active goal and promotes the queued one", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({ objective: completeTask("q3a.txt", "FIRST") });
      qbs.goalController.enqueue(completeTask("q3b.txt", "SECOND"));

      const promoted = qbs.goalController.cancelAndPromote(); // drop A before it runs
      expect(promoted).not.toBeNull();
      expect(qbs.goalController.peekActive()?.objective).toContain("q3b.txt");

      await qbs.goalController.drive(); // run B
      expect(readFileSync(join(cwd, "q3b.txt"), "utf-8")).toContain("SECOND");
      expect(existsSync(join(cwd, "q3a.txt"))).toBe(false); // A never ran
    });
  });
});

describeE2E("E2E-Q4 — model enqueues a follow-up that drains", () => {
  it("enqueue_goal registers follow-up work that runs after the current goal", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({
        objective:
          "Do these steps in order: (1) create main.txt containing MAIN; (2) call enqueue_goal " +
          "with objective 'create followup.txt containing FOLLOWUP, then call " +
          "update_goal(status=\"complete\")'; (3) call update_goal(status=\"complete\") for the " +
          "current goal.",
      });

      const results = await qbs.goalController.drive();

      expect(results.length).toBeGreaterThanOrEqual(2); // current + the follow-up
      expect(existsSync(join(cwd, "main.txt"))).toBe(true);
      expect(readFileSync(join(cwd, "followup.txt"), "utf-8")).toContain("FOLLOWUP");
      expect(qbs.goalController.listQueue().queue).toEqual([]);
    });
  });
});
