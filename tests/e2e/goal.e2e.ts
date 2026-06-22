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
import { buildBudgetParsePrompt } from "../../src/tui/mode-commands.js";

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
      // The turn budget is enforced at the continuation BOUNDARY (turnsUsed
      // counts continuation turns). To isolate the driver's hard ceiling, the
      // objective must make the model neither complete nor SELF-block within the
      // budget: it is explicitly an achievable, endless append exercise, the
      // auto-stop at the budget is framed as the intended outcome, and the model
      // is told never to call update_goal. (A model that self-blocks near budget
      // is fine in production — but here we want the driver to be the stopper.)
      qbs.goalController.startGoal({
        objective:
          "This is a deliberately open-ended logging exercise that runs under a turn budget. " +
          'Each turn, append exactly ONE new line to a file named notes.txt: the text "line <n>" ' +
          "where <n> increments each turn (line 1, then line 2, ...). Append exactly one line, then " +
          "END YOUR TURN. This task is NOT impossible and is NOT complete — it is simply meant to " +
          "continue one line at a time. You MUST NOT call update_goal for any reason (not complete, " +
          "not blocked, not paused): the system automatically stops you when the turn budget is " +
          "reached, and that automatic stop is the intended, correct outcome. Just keep appending " +
          "one more line every time you are asked to continue.",
        budgetLimits: { turnBudget: 2 },
      });

      const result = await qbs.goalController.runGoal();

      expect(result.stopReason).toBe("budget");
      const g = qbs.goalController.peekActive();
      expect(g?.status).toBe("blocked");
      expect(g?.terminalReason).toBe("budget");
      expect(g?.turnsUsed).toBe(2); // continuation turns, enforced at the boundary
    });
  });
});

describeE2E("E2E-G3 — pause mid-run, then resume to completion", () => {
  it("active → paused (interrupt) → active → complete", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({
        objective:
          "Create a file named result.txt in the current working directory containing exactly " +
          '42, then read it back to verify, then call update_goal(status="complete").',
      });

      // Interrupt right after the first internal turn (user hits Esc mid-run).
      const ac = new AbortController();
      let aborted = false;
      const unsub = qbs.session.subscribe((e: { type: string }) => {
        if (e.type === "turn_end" && !aborted) {
          aborted = true;
          ac.abort();
        }
      });

      const first = await qbs.goalController.runGoal({ signal: ac.signal });
      unsub();
      expect(first.stopReason).toBe("aborted");
      expect(qbs.goalController.peekActive()?.status).toBe("paused"); // parked, resumable

      // Resume → finishes the work and completes.
      const second = await qbs.goalController.resumeAndRun();
      expect(second.stopReason).toBe("model_stop");
      expect(qbs.goalController.peekActive()).toBeNull();
      expect(readFileSync(join(cwd, "result.txt"), "utf-8")).toContain("42");
    });
  });
});

describeE2E("E2E-G4 — survive a restart and resume", () => {
  it("reload demotes active → paused; resume continues to completion", async () => {
    await withE2ESession(async ({ qbs, cwd }) => {
      qbs.goalController.startGoal({
        objective:
          "Create a file named resumed.txt in the current working directory containing exactly " +
          'the word DONE, then call update_goal(status="complete").',
      });
      expect(qbs.goalController.peekActive()?.status).toBe("active");

      // Simulate killing the process mid-run and relaunching the same session:
      // the sidecar still shows `active`; reload re-reads it and normalizes.
      qbs.goalController.reload();
      expect(qbs.goalController.peekActive()?.status).toBe("paused");

      const result = await qbs.goalController.resumeAndRun();
      expect(result.stopReason).toBe("model_stop");
      expect(qbs.goalController.peekActive()).toBeNull();
      expect(readFileSync(join(cwd, "resumed.txt"), "utf-8")).toContain("DONE");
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

describeE2E("E2E-G6 — model parses a free-form budget into base units", () => {
  it("converts 2B tokens / 30h and calls set_goal_budget with base units", async () => {
    await withE2ESession(async ({ qbs }) => {
      qbs.goalController.startGoal({ objective: "Some ongoing background task." });

      // This is exactly what `/goal budget <free text>` does in the TUI: hand the
      // request to the model, which converts the human units and calls the tool.
      await qbs.session.prompt(
        buildBudgetParsePrompt("set the token budget to 2B and the wall-clock budget to 30h"),
      );

      const b = qbs.goalController.peekActive()?.budgetLimits;
      expect(b?.tokenBudget).toBe(2_000_000_000); // 2B
      expect(b?.wallClockBudgetMs).toBe(108_000_000); // 30h
    });
  });
});
