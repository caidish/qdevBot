/**
 * Goal driver policy (Spec 2) — configures the ContinuationDriver for goal mode:
 * the continuation prompt and the `shouldContinue` stop predicate that reads the
 * goal status + budget at each turn boundary.
 *
 * Promote-on-complete queue draining is layered on in P5 (the controller calls
 * promoteNext when this policy reports model_stop via complete).
 *
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal
 */

import type { GoalStore, GoalStatus } from "./store.js";
import type {
  DriverUsage,
  ShouldContinueContext,
  ShouldContinueResult,
  StopReason,
} from "../loop/types.js";

/**
 * Static "continue" stand-in re-sent each goal iteration. P6 prepends a recap
 * instruction; for now it is a plain continuation directive analogous to
 * kimi-code's GOAL_CONTINUATION_PROMPT.
 */
export const GOAL_CONTINUATION_PROMPT =
  "Continue working toward the goal. Take the next concrete step. " +
  'When the objective is fully achieved and verified, call update_goal(status="complete"). ' +
  'If it cannot be achieved, call update_goal(status="blocked") and explain why.';

export interface GoalBudgetGuardDeps {
  store: GoalStore;
  now?: () => number;
}

/**
 * Build the per-INTERNAL-turn budget guard (driver `onInternalTurn`). Runs on
 * every internal turn boundary DURING a prompt — a single session.prompt() runs
 * many internal turns, so the budget must be enforced here (abort mid-prompt),
 * not only between prompts. Increments the goal's turn counter, records token
 * usage, and returns "budget" (after marking the goal blocked) when over budget.
 */
export function buildGoalBudgetGuard(
  deps: GoalBudgetGuardDeps,
): (usage: DriverUsage) => StopReason | null {
  const now = deps.now ?? Date.now;
  return (usage: DriverUsage): StopReason | null => {
    const { store } = deps;
    store.incrementTurn();
    store.recordTokenUsage(usage.totalTokens);
    if (store.isOverBudget(now())) {
      store.markBlocked("budget");
      return "budget";
    }
    return null;
  };
}

export interface GoalShouldContinueDeps {
  /** Return AND clear the pending model status change (set by update_goal). */
  takePendingStatusChange: () => GoalStatus | null;
}

/**
 * Build the goal-mode prompt-boundary predicate (driver `shouldContinue`),
 * evaluated when a prompt() converges. It honors a model-initiated status change
 * (complete → model_stop; blocked/paused → blocked; active → continue) and
 * otherwise re-prompts the model to keep working toward the goal. Budget is
 * handled by the per-internal-turn guard above, not here.
 */
export function buildGoalShouldContinue(
  deps: GoalShouldContinueDeps,
): (ctx: ShouldContinueContext) => ShouldContinueResult {
  return (_ctx: ShouldContinueContext): ShouldContinueResult => {
    const pending = deps.takePendingStatusChange();
    if (pending) {
      if (pending === "complete") return { continue: false, reason: "model_stop" };
      if (pending === "active") return { continue: true }; // resumed mid-run
      return { continue: false, reason: "blocked" }; // blocked | paused → park
    }
    return { continue: true }; // converged without completing → re-prompt
  };
}
