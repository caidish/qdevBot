/**
 * P6-T2 — Recap real-API E2E (Tier T1). Gated behind QDEVBOT_E2E=1.
 *
 *   E2E-R1: a multi-turn goal emits <recap> each turn → goal.recap.updated fires
 *           + sidecar lastRecap populated.
 *   E2E-R2: queue A→B → recap resets on promotion (captured under each goalId).
 *   E2E-R3: a turn told to omit <recap> degrades gracefully (run still completes).
 */

import { it, expect } from "vitest";
import { describeE2E, withE2ESession } from "./support/harness.js";

const completeTask = (file: string, content: string): string =>
  `Create a file named ${file} in the current working directory containing exactly ${content}, ` +
  `then call update_goal(status="complete").`;

describeE2E("E2E-R1 — recap emitted, captured, and surfaced", () => {
  it("fires goal.recap.updated with State/Done/Next content", async () => {
    await withE2ESession(async ({ qbs }) => {
      const events: { recap: string | null; goalId: string }[] = [];
      const unsub = qbs.goalController.onRecapUpdated((e) => events.push(e));

      qbs.goalController.startGoal({
        objective:
          "Work step by step, one step per turn (end your turn between steps): (1) create " +
          "a1.txt containing 1; (2) create a2.txt containing 2; (3) verify both exist, then call " +
          'update_goal(status="complete").',
      });

      await qbs.goalController.drive();
      unsub();

      // The recap event fires only after store.setRecap, so a fired event with
      // recap content == the sidecar lastRecap was populated for that goal.
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events.some((e) => e.recap && /State|Next|Done/.test(e.recap))).toBe(true);
    });
  });
});

describeE2E("E2E-R2 — recap resets on queued-goal promotion", () => {
  it("captures recaps under each goal's own id (no stale carryover)", async () => {
    await withE2ESession(async ({ qbs }) => {
      const events: { recap: string | null; goalId: string }[] = [];
      const unsub = qbs.goalController.onRecapUpdated((e) => events.push(e));

      qbs.goalController.startGoal({ objective: completeTask("ralpha.txt", "ALPHA") });
      qbs.goalController.enqueue(completeTask("rbeta.txt", "BETA"));

      await qbs.goalController.drive(); // A completes → B promoted → B completes
      unsub();

      // Each goal captured recaps under its own goalId → B started fresh (reset).
      const goalIds = new Set(events.map((e) => e.goalId));
      expect(goalIds.size).toBeGreaterThanOrEqual(2);
      expect(qbs.goalController.listQueue().queue).toEqual([]);
    });
  });
});

describeE2E("E2E-R3 — missing recap degrades gracefully", () => {
  it("completes without error even when a turn omits the <recap> block", async () => {
    await withE2ESession(async ({ qbs }) => {
      qbs.goalController.startGoal({
        objective:
          "Create a file named r3.txt containing OK. For this task, do NOT include any <recap> " +
          'block in your replies. Then call update_goal(status="complete").',
      });

      const results = await qbs.goalController.drive();
      // The loop must not break on a missing recap.
      expect(results[results.length - 1].stopReason).toBe("model_stop");
      expect(qbs.goalController.peekActive()).toBeNull();
    });
  });
});
