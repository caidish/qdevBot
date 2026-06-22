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
 * P2: single-goal lifecycle + budget math + durable persistence + replay
 * normalization. Queue operations are added in P5.
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal-data
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { getGoalsDir, type GoalBudgetLimits } from "../config.js";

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
  /** Latest captured <recap> (display/observability only; resets on promotion). */
  lastRecap?: string;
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

/** Maximum objective length (chars), mirroring kimi-code's queue validation. */
export const MAX_OBJECTIVE_CHARS = 4000;

export interface CreateGoalInput {
  objective: string;
  completionCriterion?: string;
  budgetLimits?: GoalBudgetLimits;
}

export interface BudgetReport {
  turnsUsed: number;
  tokensUsed: number;
  /** Live wall-clock (includes the running active segment). */
  wallClockMs: number;
  limits: GoalBudgetLimits;
  overBudget: boolean;
  exceeded: { turn: boolean; token: boolean; wallClock: boolean };
}

// ── Pure budget helpers ─────────────────────────────────────────────────

/** Live wall-clock for a goal: frozen total + the currently-running segment. */
export function liveWallClockMs(state: GoalState, now: number): number {
  const live =
    state.status === "active" && typeof state.wallClockResumedAt === "number"
      ? Math.max(0, now - state.wallClockResumedAt)
      : 0;
  return state.wallClockMs + live;
}

/** Compute the per-axis budget report. Only axes with a set limit can be exceeded. */
export function computeBudgetReport(state: GoalState, now: number): BudgetReport {
  const { turnBudget, tokenBudget, wallClockBudgetMs } = state.budgetLimits;
  const wallClockMs = liveWallClockMs(state, now);
  const exceeded = {
    turn: typeof turnBudget === "number" && state.turnsUsed >= turnBudget,
    token: typeof tokenBudget === "number" && state.tokensUsed >= tokenBudget,
    wallClock: typeof wallClockBudgetMs === "number" && wallClockMs >= wallClockBudgetMs,
  };
  return {
    turnsUsed: state.turnsUsed,
    tokensUsed: state.tokensUsed,
    wallClockMs,
    limits: state.budgetLimits,
    overBudget: exceeded.turn || exceeded.token || exceeded.wallClock,
    exceeded,
  };
}

/** Whether any set budget axis is exceeded. */
export function isOverBudget(state: GoalState, now: number): boolean {
  return computeBudgetReport(state, now).overBudget;
}

function emptySidecar(): GoalSidecar {
  return { schemaVersion: GOAL_SCHEMA_VERSION, active: null, queue: [] };
}

export interface GoalStoreOptions {
  /** Directory holding `<sessionId>.json`. Defaults to ~/.qdevbot/goals. */
  goalsDir?: string;
  /** Clock injection (testing). Defaults to Date.now. */
  now?: () => number;
  /** ID generator injection (testing). Defaults to randomUUID. */
  idGen?: () => string;
}

/**
 * Durable single-goal store (+ queue field, drained in P5). Holds in-memory
 * state synced to one atomic JSON file per session.
 */
export class GoalStore {
  private sidecar: GoalSidecar;
  private readonly file: string;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly idGen: () => string;

  constructor(sessionId: string, opts: GoalStoreOptions = {}) {
    this.dir = opts.goalsDir ?? getGoalsDir();
    this.file = join(this.dir, `${sessionId}.json`);
    this.now = opts.now ?? Date.now;
    this.idGen = opts.idGen ?? randomUUID;
    this.sidecar = this.load();
  }

  // ── Read ───────────────────────────────────────────────────────────────

  /** The active goal (deep copy), or null. */
  get(): GoalState | null {
    return this.sidecar.active ? { ...this.sidecar.active } : null;
  }

  /** Full sidecar snapshot (deep copy). */
  getSidecar(): GoalSidecar {
    return {
      schemaVersion: this.sidecar.schemaVersion,
      active: this.sidecar.active ? { ...this.sidecar.active } : null,
      queue: this.sidecar.queue.map((q) => ({ ...q })),
    };
  }

  /** Read view: active goal + ordered pending queue (head first). */
  list(): { active: GoalState | null; queue: PendingGoal[] } {
    return { active: this.get(), queue: this.sidecar.queue.map((q) => ({ ...q })) };
  }

  /** The next pending goal to promote, or null. */
  peek(): PendingGoal | null {
    return this.sidecar.queue[0] ? { ...this.sidecar.queue[0] } : null;
  }

  // ── Queue operations (FIFO; index 0 = head/next) ──────────────────────────

  /** Validate + append a lightweight PendingGoal to the queue tail. */
  enqueue(objective: string): PendingGoal {
    const obj = objective?.trim() ?? "";
    if (obj.length === 0) throw new Error("GOAL_INVALID: objective must be non-empty.");
    if (obj.length > MAX_OBJECTIVE_CHARS) {
      throw new Error(`GOAL_INVALID: objective exceeds ${MAX_OBJECTIVE_CHARS} chars.`);
    }
    const ts = new Date(this.now()).toISOString();
    const pending: PendingGoal = { id: this.idGen(), objective: obj, createdAt: ts, updatedAt: ts };
    this.sidecar.queue.push(pending);
    this.persist();
    return { ...pending };
  }

  /** Move a pending goal up/down one slot (bounds-clamped; no-op if absent/at edge). */
  reorder(id: string, direction: "up" | "down"): void {
    const q = this.sidecar.queue;
    const idx = q.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const swap = direction === "up" ? idx - 1 : idx + 1;
    if (swap < 0 || swap >= q.length) return;
    [q[idx], q[swap]] = [q[swap], q[idx]];
    this.persist();
  }

  /** Remove one pending goal by id (no-op if absent). Active goal untouched. */
  remove(id: string): void {
    const before = this.sidecar.queue.length;
    this.sidecar.queue = this.sidecar.queue.filter((p) => p.id !== id);
    if (this.sidecar.queue.length !== before) this.persist();
  }

  /** Empty the queue. Active goal untouched. */
  clearQueue(): void {
    if (this.sidecar.queue.length === 0) return;
    this.sidecar.queue = [];
    this.persist();
  }

  /**
   * The bridge: promote the head of the queue into the active slot. Gated — if a
   * goal is already active and `replace` is not set, returns null (no promotion).
   * Pops the head and mints a fresh GoalState (new id, counters 0, supplied
   * budget) in ONE atomic write so a crash can't lose or double-run the head.
   *
   * `onActivate` runs after the write; if it throws, the head is restored and the
   * prior active slot reinstated (kimi-code's restore-on-failure), then rethrown.
   */
  promoteNext(
    opts: {
      replace?: boolean;
      budgetLimits?: GoalBudgetLimits;
      onActivate?: (goal: GoalState) => void;
    } = {},
  ): GoalState | null {
    if (this.sidecar.active && !opts.replace) return null;
    const head = this.sidecar.queue[0];
    if (!head) return null;

    const prevActive = this.sidecar.active;
    const prevQueue = this.sidecar.queue.map((q) => ({ ...q }));

    const goal: GoalState = {
      goalId: this.idGen(),
      objective: head.objective,
      status: "active",
      turnsUsed: 0,
      tokensUsed: 0,
      wallClockMs: 0,
      wallClockResumedAt: this.now(),
      budgetLimits: { ...(opts.budgetLimits ?? {}) },
    };
    this.sidecar.active = goal;
    this.sidecar.queue = this.sidecar.queue.slice(1);
    this.persist();

    if (opts.onActivate) {
      try {
        opts.onActivate(goal);
      } catch (err) {
        this.sidecar.active = prevActive;
        this.sidecar.queue = prevQueue;
        this.persist();
        throw err;
      }
    }
    return { ...goal };
  }

  /** Budget report for the active goal, or null when no goal is active. */
  budgetReport(now: number = this.now()): BudgetReport | null {
    return this.sidecar.active ? computeBudgetReport(this.sidecar.active, now) : null;
  }

  /** Whether the active goal is over budget (false when no goal). */
  isOverBudget(now: number = this.now()): boolean {
    return this.sidecar.active ? isOverBudget(this.sidecar.active, now) : false;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Create (or replace) the active goal. Throws GOAL_ALREADY_EXISTS if one is
   * active and `replace` is not set.
   */
  create(input: CreateGoalInput, opts: { replace?: boolean } = {}): GoalState {
    const objective = input.objective?.trim() ?? "";
    if (objective.length === 0) {
      throw new Error("GOAL_INVALID: objective must be non-empty.");
    }
    if (objective.length > MAX_OBJECTIVE_CHARS) {
      throw new Error(`GOAL_INVALID: objective exceeds ${MAX_OBJECTIVE_CHARS} chars.`);
    }
    if (this.sidecar.active && !opts.replace) {
      throw new Error("GOAL_ALREADY_EXISTS: a goal is already active (use replace).");
    }
    const goal: GoalState = {
      goalId: this.idGen(),
      objective,
      completionCriterion: input.completionCriterion,
      status: "active",
      turnsUsed: 0,
      tokensUsed: 0,
      wallClockMs: 0,
      wallClockResumedAt: this.now(),
      budgetLimits: { ...(input.budgetLimits ?? {}) },
    };
    this.sidecar.active = goal;
    this.persist();
    return { ...goal };
  }

  /** active → paused (freezes wall-clock). No-op when not active. */
  pause(): GoalState | null {
    const g = this.sidecar.active;
    if (!g || g.status !== "active") return this.get();
    this.freezeWallClock(g);
    g.status = "paused";
    this.persist();
    return { ...g };
  }

  /** paused/blocked → active (restarts wall-clock, clears terminal reason). */
  resume(): GoalState | null {
    const g = this.sidecar.active;
    if (!g || g.status === "active" || g.status === "complete") return this.get();
    g.status = "active";
    g.wallClockResumedAt = this.now();
    g.terminalReason = undefined;
    this.persist();
    return { ...g };
  }

  /** active → blocked (system stop; resumable). Records terminalReason. */
  markBlocked(reason?: string): GoalState | null {
    const g = this.sidecar.active;
    if (!g) return null;
    this.freezeWallClock(g);
    g.status = "blocked";
    g.terminalReason = reason;
    this.persist();
    return { ...g };
  }

  /**
   * markComplete is transient: returns a `complete` snapshot for announcement,
   * then clears the active slot (a complete goal never rests on disk).
   */
  markComplete(): GoalState | null {
    const g = this.sidecar.active;
    if (!g) return null;
    this.freezeWallClock(g);
    const snapshot: GoalState = { ...g, status: "complete", wallClockResumedAt: undefined };
    this.sidecar.active = null;
    this.persist();
    return snapshot;
  }

  /** Cancel (abandon) the active goal, clearing the slot. */
  cancel(): void {
    this.sidecar.active = null;
    this.persist();
  }

  /** Merge budget limits into the active goal. */
  setBudget(limits: GoalBudgetLimits): GoalState | null {
    const g = this.sidecar.active;
    if (!g) return null;
    g.budgetLimits = { ...g.budgetLimits, ...limits };
    this.persist();
    return { ...g };
  }

  /** Record the latest token footprint (monotonic). */
  recordTokenUsage(totalTokens: number): void {
    const g = this.sidecar.active;
    if (!g) return;
    if (totalTokens > g.tokensUsed) g.tokensUsed = totalTokens;
    this.persist();
  }

  /** Increment the active goal's turn counter. */
  incrementTurn(): void {
    const g = this.sidecar.active;
    if (!g) return;
    g.turnsUsed += 1;
    this.persist();
  }

  /** Set (or clear) the active goal's captured recap. */
  setRecap(recap: string | null): void {
    const g = this.sidecar.active;
    if (!g) return;
    if (recap === null) delete g.lastRecap;
    else g.lastRecap = recap;
    this.persist();
  }

  /**
   * Reconcile after a process restart: a still-`active` goal can't survive a
   * restart, so demote it to `paused` (freezing its clock); drop any stray
   * `complete`; preserve `paused`/`blocked`.
   */
  normalizeAfterReplay(): void {
    const g = this.sidecar.active;
    if (!g) return;
    if (g.status === "complete") {
      this.sidecar.active = null;
      this.persist();
      return;
    }
    if (g.status === "active") {
      this.freezeWallClock(g);
      g.status = "paused";
      this.persist();
    }
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private freezeWallClock(g: GoalState): void {
    if (g.status === "active" && typeof g.wallClockResumedAt === "number") {
      g.wallClockMs += Math.max(0, this.now() - g.wallClockResumedAt);
    }
    g.wallClockResumedAt = undefined;
  }

  private load(): GoalSidecar {
    if (!existsSync(this.file)) return emptySidecar();
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf-8")) as Partial<GoalSidecar>;
      return {
        schemaVersion: GOAL_SCHEMA_VERSION,
        active: parsed.active ?? null,
        queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      };
    } catch {
      // Corrupt sidecar — start fresh rather than crash the session.
      return emptySidecar();
    }
  }

  private persist(): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.sidecar, null, 2), "utf-8");
    renameSync(tmp, this.file);
  }
}
