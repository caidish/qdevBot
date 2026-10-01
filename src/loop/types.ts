/**
 * Loop mode (Spec 1) — ContinuationDriver input/result types and stop reasons.
 *
 * The driver sits ABOVE Pi-Agent's `session.prompt()` (which runs one full
 * turn) and re-prompts turn-after-turn until a stop predicate fires. Goal mode
 * (Spec 2) is a policy that configures this same driver.
 *
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#loop-api
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Why a driver run stopped. */
export type StopReason =
  | "model_stop" // model called end_loop (loop) or update_goal(complete) (goal)
  | "max_iterations" // policy iteration count reached (loop)
  | "budget" // goal token/turn/wall-clock budget reached → markBlocked (goal)
  | "blocked" // model called update_goal(blocked) or a prompt-hook block (goal)
  | "aborted" // user Esc / shutdown (session.abort())
  | "error" // provider/runtime failure
  | "hard_cap"; // absolute whole-run safety ceiling (defense-in-depth)

/** Running totals across a driver run (aggregated from session events). */
export interface DriverUsage {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  wallClockMs: number;
}

/** Per-iteration callback payload (UI / accounting). */
export interface IterationStats {
  iteration: number;
  usage: DriverUsage;
  lastText: string;
}

/** Context handed to the policy stop predicate at each turn boundary. */
export interface ShouldContinueContext {
  iteration: number;
  usage: DriverUsage;
  /** Final assistant text of the turn that just completed. */
  lastText: string;
}

/** Policy stop predicate result. `reason` is used when `continue` is false. */
export interface ShouldContinueResult {
  continue: boolean;
  reason?: StopReason;
}

/** Inputs to a single ContinuationDriver run. */
export interface DriverRunOptions {
  session: AgentSession;
  signal?: AbortSignal;
  /** The user's initial prompt (iteration 0). */
  firstMessage: string;
  /** The autonomous "continue" stand-in for iterations ≥ 1. */
  buildContinuation: (iteration: number) => string;
  /** Policy hook, evaluated at each turn boundary. */
  shouldContinue: (
    ctx: ShouldContinueContext,
  ) => ShouldContinueResult | Promise<ShouldContinueResult>;
  /** Policy iteration cap (e.g. `/loop N`). */
  maxIterations: number;
  /** Absolute safety ceiling (config). */
  hardCap: number;
  /** UI / accounting callback fired after each iteration. */
  onIteration?: (stats: IterationStats) => void;
  /**
   * Called on each INTERNAL turn boundary (turn_end) DURING a prompt — a single
   * session.prompt() runs many internal turns to convergence. Return a StopReason
   * to abort the in-flight prompt and stop the whole run with that reason; return
   * null/void to keep going. Goal mode uses this to enforce per-turn / token /
   * wall-clock budgets mid-prompt (the SubagentRunner abort pattern).
   */
  onInternalTurn?: (usage: DriverUsage) => StopReason | null | void;
  /**
   * Called on each internal turn_end with the assistant message's text content.
   * Used by goal mode to capture the emitted <recap> for display/observability
   * (no re-injection).
   */
  onAssistantTurn?: (text: string) => void;
}

/** Outcome of a ContinuationDriver run. */
export interface DriverResult {
  stopReason: StopReason;
  iterations: number;
  usage: DriverUsage;
  /** Final assistant text of the last turn that ran. */
  lastText: string;
}
