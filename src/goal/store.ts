/**
 * GoalStore (Spec 2) — durable per-session sidecar holding the one active goal
 * and the FIFO queue of pending goals.
 *
 * Sidecar v2 (one atomic JSON file per session under ~/.qdevbot/goals/):
 *   { schemaVersion: 2, active: GoalState | null, queue: PendingGoal[] }
 *
 * Invariant: at most one `active` goal; the queue is a plain ordered list of
 * inert objectives. A goal carries lifecycle + accounting state ONLY while it
 * occupies the single `active` slot.
 *
 * P0 scaffolding: stable types + class shell. Lifecycle/budget/queue logic
 * lands in P2 (single goal) and P5 (queue).
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal-data
 */

import type { GoalBudgetLimits } from "../config.js";

export type { GoalBudgetLimits };

/** Lifecycle status of the active goal. `complete` is transient (never on disk). */
export type GoalStatus = "active" | "paused" | "blocked" | "complete";

/** The one rich, accounted goal occupying the active slot. */
export interface GoalState {
  goalId: string;
  objective: string;
  completionCriterion?: string;
  status: GoalStatus;
  turnsUsed: number;
  tokensUsed: number;
  /** Accumulated active wall-clock (frozen segments; live segment via wallClockResumedAt). */
  wallClockMs: number;
  /** Epoch ms when the goal (re)entered `active`; undefined when not active. */
  wallClockResumedAt?: number;
  budgetLimits: GoalBudgetLimits;
  /** Reason a goal reached a terminal/parked state (e.g. "budget", "model"). */
  terminalReason?: string;
}

/** A lightweight queued objective — no status, no counters, no budget. */
export interface PendingGoal {
  id: string;
  objective: string;
  createdAt: string;
  updatedAt: string;
}

/** The durable sidecar shape (schemaVersion 2). */
export interface GoalSidecar {
  schemaVersion: 2;
  active: GoalState | null;
  queue: PendingGoal[];
}

export const GOAL_SCHEMA_VERSION = 2 as const;

/**
 * GoalStore class shell — implemented in P2 (single goal) and P5 (queue).
 */
export class GoalStore {
  // Intentionally empty in P0. P2 adds construction, persistence, lifecycle
  // setters and budget math; P5 adds the queue operations.
}
