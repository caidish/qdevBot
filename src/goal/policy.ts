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
 * Static "continue" directive that leads each goal continuation turn. The
 * controller appends the live goal reminder (objective + progress + budget +
 * recap instruction) after it, so the model re-orients once per continuation
 * turn — at the boundary, not per internal step (mirrors kimi-code's
 * `injectGoal()` at the turn boundary).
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
 * every internal turn boundary DURING a prompt. It is the token / wall-clock
 * SAFETY NET: a single session.prompt() runs many internal turns to
 * convergence, so a non-converging turn could blow far past a token or
 * wall-clock budget before the next continuation boundary — this aborts it
 * mid-prompt. It does NOT count turns: `turnsUsed` is incremented once per
 * continuation turn at the boundary (see {@link buildGoalShouldContinue}), so a
 * turn budget alone is enforced there, not here.
 */
export function buildGoalBudgetGuard(
  deps: GoalBudgetGuardDeps,
): (usage: DriverUsage) => StopReason | null {
  const now = deps.now ?? Date.now;
  return (usage: DriverUsage): StopReason | null => {
    const { store } = deps;
    store.recordTokenUsage(usage.totalTokens);
    if (store.isOverBudget(now())) {
      store.markBlocked("budget");
      return "budget";
    }
    return null;
  };
}

export interface GoalShouldContinueDeps {
  store: GoalStore;
  /** Return AND clear the pending model status change (set by update_goal). */
  takePendingStatusChange: () => GoalStatus | null;
  now?: () => number;
}

/**
 * Build the goal-mode prompt-boundary predicate (driver `shouldContinue`),
 * evaluated once when a prompt() converges — i.e. once per continuation turn.
 *
 * This is where a continuation turn is counted: `incrementTurn()` fires here
 * (per continuation turn, mirroring kimi-code), NOT per internal step. It then
 * honors a model-initiated status change (complete → model_stop; blocked/paused
 * → blocked; active → continue), and otherwise enforces the budget at the
 * boundary (a turn budget trips here; token / wall-clock may also trip
 * mid-prompt via the guard above) before re-prompting.
 */
export function buildGoalShouldContinue(
  deps: GoalShouldContinueDeps,
): (ctx: ShouldContinueContext) => ShouldContinueResult {
  const now = deps.now ?? Date.now;
  return (_ctx: ShouldContinueContext): ShouldContinueResult => {
    // The continuation turn that just converged is counted here, so `turnsUsed`
    // measures continuation turns (and includes the turn the model completes in).
    deps.store.incrementTurn();

    const pending = deps.takePendingStatusChange();
    if (pending) {
      if (pending === "complete") return { continue: false, reason: "model_stop" };
      if (pending === "active") return { continue: true }; // resumed mid-run
      return { continue: false, reason: "blocked" }; // blocked | paused → park
    }
    if (deps.store.isOverBudget(now())) {
      deps.store.markBlocked("budget");
      return { continue: false, reason: "budget" };
    }
    return { continue: true }; // converged without completing → re-prompt
  };
}
