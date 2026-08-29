/**
 * GoalController (Spec 2) — wires goal mode together: owns the GoalStore, the
 * update_goal tool, the goal-reminder injector, and runs the ContinuationDriver
 * with the goal policy.
 *
 * Two-phase construction (like LoopController): created BEFORE the AgentSession
 * so its `tools` + `injector` can be registered, then `attachSession()` is
 * called once the session exists. The store is created lazily on first use
 * (keyed by the session id), so sessions that never use goal mode write no file.
 *
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal
 */

import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GoalConfig, LoopConfig, RecapConfig, GoalBudgetLimits } from "../config.js";
import { ContinuationDriver } from "../loop/driver.js";
import type { DriverResult, IterationStats } from "../loop/types.js";
import { GoalStore, type GoalState, type GoalStatus, type PendingGoal } from "./store.js";
import {
  createUpdateGoalTool,
  createEnqueueGoalTool,
  createSetGoalBudgetTool,
  type UpdateGoalOutcome,
} from "./tools.js";
import { buildGoalReminder } from "./injector.js";
import { captureRecap } from "./recap.js";
import {
  GOAL_CONTINUATION_PROMPT,
  buildGoalShouldContinue,
  buildGoalBudgetGuard,
} from "./policy.js";

export interface GoalControllerDeps {
  goalConfig: GoalConfig;
  loopConfig: LoopConfig;
  recapConfig: RecapConfig;
  /** Override the goals sidecar directory (testing). */
  goalsDir?: string;
  now?: () => number;
  idGen?: () => string;
}

/** Fired when the captured recap changes (TUI/RPC observability). */
export type RecapListener = (event: { recap: string | null; goalId: string }) => void;

export interface StartGoalInput {
  objective: string;
  completionCriterion?: string;
  /** Per-goal budget overrides layered over goalConfig.defaultBudget. */
  budgetLimits?: GoalBudgetLimits;
}

export interface RunGoalOptions {
  signal?: AbortSignal;
  onIteration?: (stats: IterationStats) => void;
}

export class GoalController {
  /** Tools to register on the AgentSession (always registered; gated at runtime). */
  readonly tools: ToolDefinition[];
  private session: AgentSession | null = null;
  private storeInstance: GoalStore | null = null;
  private pendingStatusChange: GoalStatus | null = null;
  private lastCompleted: GoalState | null = null;
  /** enqueue_goal calls made during the current drive() — reset each run. */
  private enqueuesThisRun = 0;
  private recapListeners = new Set<RecapListener>();

  constructor(private readonly deps: GoalControllerDeps) {
    this.tools = [
      createUpdateGoalTool((status) => this.onUpdateGoal(status)),
      createEnqueueGoalTool((objective) => this.onEnqueueGoal(objective)),
      createSetGoalBudgetTool((limits) => this.onSetGoalBudget(limits)),
    ];
  }

  attachSession(session: AgentSession): void {
    this.session = session;
  }

  /**
   * Lazily create the per-session store (no file write until a goal exists).
   * On first load, normalizeAfterReplay() demotes any goal left `active` by a
   * previous process to `paused` (a continuation can't survive a restart) — a
   * no-op for a fresh session. Within one process the store is memoized, so a
   * goal created and running here stays `active`.
   */
  get store(): GoalStore {
    if (!this.storeInstance) {
      if (!this.session) {
        throw new Error("GoalController: no session attached.");
      }
      this.storeInstance = new GoalStore(this.session.sessionId, {
        goalsDir: this.deps.goalsDir,
        now: this.deps.now,
        idGen: this.deps.idGen,
      });
      this.storeInstance.normalizeAfterReplay();
    }
    return this.storeInstance;
  }

  /**
   * Re-read the sidecar from disk and re-normalize — simulates a process
   * restart resuming the same session. The real resume path (a fresh process /
   * session) gets this automatically via the normalize-on-first-load above.
   */
  reload(): void {
    this.storeInstance = null;
    void this.store; // force re-creation + normalize
  }

  /** The active goal snapshot, or null. */
  peekActive(): GoalState | null {
    return this.store.get();
  }

  /** Snapshot of the last completed goal (for surfaces reporting). */
  getLastCompleted(): GoalState | null {
    return this.lastCompleted;
  }

  /**
   * Build the active-goal reminder for the current store state. Appended to the
   * message that leads each continuation turn (the boundary), so the model
   * re-orients once per continuation turn rather than per internal step — this
   * preserves prompt caching and stops recap/reminder churn (see kimi-code's
   * `injectGoal()` boundary cadence). Returns "" when no goal is active.
   */
  private buildReminderNow(): string {
    const active = this.store.get();
    if (!active) return "";
    return buildGoalReminder(
      active,
      this.store.getSidecar().queue.length,
      (this.deps.now ?? Date.now)(),
      this.deps.recapConfig.enabled,
    );
  }

  /** Subscribe to recap updates (goal.recap.updated). Returns an unsubscribe fn. */
  onRecapUpdated(listener: RecapListener): () => void {
    this.recapListeners.add(listener);
    return () => this.recapListeners.delete(listener);
  }

  /** Capture a fresh <recap> from the turn's assistant text (display only). */
  private captureRecapFromTurn(text: string): void {
    if (!this.deps.recapConfig.enabled) return;
    const active = this.store.get();
    if (!active) return;
    const prev = active.lastRecap ?? null;
    const next = captureRecap(text, prev, this.deps.recapConfig.maxChars);
    if (next !== prev) {
      this.store.setRecap(next);
      for (const l of this.recapListeners) l({ recap: next, goalId: active.goalId });
    }
  }

  /** Create (or replace) the active goal with the config default budget applied. */
  startGoal(input: StartGoalInput, opts: { replace?: boolean } = {}): GoalState {
    const budgetLimits: GoalBudgetLimits = {
      ...this.deps.goalConfig.defaultBudget,
      ...input.budgetLimits,
    };
    this.lastCompleted = null;
    return this.store.create(
      {
        objective: input.objective,
        completionCriterion: input.completionCriterion,
        budgetLimits,
      },
      opts,
    );
  }

  /** Drive the active goal to a terminal state (complete / blocked / aborted). */
  async runGoal(opts: RunGoalOptions = {}): Promise<DriverResult> {
    if (!this.session) throw new Error("GoalController.runGoal: no session attached.");
    const active = this.store.get();
    if (!active) throw new Error("GoalController.runGoal: no active goal.");

    this.pendingStatusChange = null;
    const cap = this.deps.loopConfig.hardCap;
    const driver = new ContinuationDriver();
    const result = await driver.run({
      session: this.session,
      signal: opts.signal,
      // Boundary injection: the objective leads turn 1, the continuation
      // directive leads every later turn, and the live goal reminder (which
      // restates the objective as <untrusted_objective>) is appended once per
      // continuation turn — not per internal step.
      firstMessage: `${active.objective}\n\n${this.buildReminderNow()}`,
      buildContinuation: () => {
        const reminder = this.buildReminderNow();
        return reminder ? `${GOAL_CONTINUATION_PROMPT}\n\n${reminder}` : GOAL_CONTINUATION_PROMPT;
      },
      shouldContinue: buildGoalShouldContinue({
        store: this.store,
        now: this.deps.now,
        takePendingStatusChange: () => {
          const p = this.pendingStatusChange;
          this.pendingStatusChange = null;
          return p;
        },
      }),
      onInternalTurn: buildGoalBudgetGuard({ store: this.store, now: this.deps.now }),
      onAssistantTurn: (text) => this.captureRecapFromTurn(text),
      maxIterations: cap,
      hardCap: cap,
      onIteration: opts.onIteration,
    });

    // pauseOnInterrupt: an aborted (Esc/shutdown) or errored run parks the goal
    // as `paused` so it stays resumable. complete/blocked/budget already set a
    // terminal status in the store via the tool callback / budget guard.
    if (result.stopReason === "aborted" || result.stopReason === "error") {
      const g = this.store.get();
      if (g && g.status === "active") this.store.pause();
    }
    return result;
  }

  /** Pause the active goal (user pause). active → paused. */
  pauseGoal(): GoalState | null {
    return this.store.pause();
  }

  /**
   * Resume a paused/blocked goal and drive it (auto-draining any queue). Returns
   * the final DriverResult.
   */
  async resumeAndRun(opts: RunGoalOptions = {}): Promise<DriverResult> {
    const g = this.store.get();
    if (!g) throw new Error("GoalController.resumeAndRun: no goal to resume.");
    if (g.status !== "active") this.store.resume();
    const results = await this.drive(opts);
    return results[results.length - 1];
  }

  /**
   * Drive the active goal and AUTO-DRAIN the queue within one run: on a goal
   * completing (model_stop), promote the next queued goal and keep looping. Any
   * non-success terminal state (blocked / budget / paused / aborted / error)
   * parks the queue and returns. Returns one DriverResult per goal driven.
   */
  async drive(opts: RunGoalOptions = {}): Promise<DriverResult[]> {
    if (!this.session) throw new Error("GoalController.drive: no session attached.");
    this.enqueuesThisRun = 0; // spawn cap is per-run
    if (!this.store.get()) {
      const promoted = this.store.promoteNext({ budgetLimits: this.deps.goalConfig.defaultBudget });
      if (!promoted) throw new Error("GoalController.drive: no active goal and empty queue.");
    }
    const results: DriverResult[] = [];
    while (true) {
      const result = await this.runGoal(opts);
      results.push(result);
      if (result.stopReason === "model_stop") {
        // Happy path → promote the next queued goal and keep going.
        const promoted = this.store.promoteNext({
          budgetLimits: this.deps.goalConfig.defaultBudget,
        });
        if (!promoted) break; // queue empty → fully drained
        continue;
      }
      break; // blocked / budget / paused / aborted / error → park the queue
    }
    return results;
  }

  // ── Queue surface (user-authored; not spawn-capped) ───────────────────────

  /** Append a follow-up objective to the queue (user action). */
  enqueue(objective: string): PendingGoal {
    return this.store.enqueue(objective);
  }

  /** Read view: active goal + ordered pending queue. */
  listQueue(): { active: GoalState | null; queue: PendingGoal[] } {
    return this.store.list();
  }

  removeFromQueue(id: string): void {
    this.store.remove(id);
  }

  reorderQueue(id: string, direction: "up" | "down"): void {
    this.store.reorder(id, direction);
  }

  clearQueue(): void {
    this.store.clearQueue();
  }

  /**
   * Drop the active goal and promote the next queued goal. Used by /goal cancel
   * (abandon active, move on) and /goal skip (drop a parked goal, move on).
   */
  cancelAndPromote(): GoalState | null {
    this.store.cancel();
    return this.store.promoteNext({ budgetLimits: this.deps.goalConfig.defaultBudget });
  }

  /** Alias for cancelAndPromote — /goal skip on a blocked/paused goal. */
  skip(): GoalState | null {
    return this.cancelAndPromote();
  }

  // ── update_goal callback ──────────────────────────────────────────────────

  private onUpdateGoal(status: GoalStatus): UpdateGoalOutcome {
    const active = this.store.get();
    if (!active) {
      return { ok: false, message: "No active goal — update_goal has no effect." };
    }
    switch (status) {
      case "active":
        this.store.resume();
        this.pendingStatusChange = "active";
        return { ok: true, message: "Goal resumed." };
      case "complete":
        this.lastCompleted = this.store.markComplete();
        this.pendingStatusChange = "complete";
        return { ok: true, message: "Goal marked complete." };
      case "blocked":
        this.store.markBlocked("model");
        this.pendingStatusChange = "blocked";
        return { ok: true, message: "Goal marked blocked." };
      case "paused":
        this.store.pause();
        this.pendingStatusChange = "paused";
        return { ok: true, message: "Goal paused." };
    }
  }

  private onEnqueueGoal(objective: string): UpdateGoalOutcome {
    const cap = this.deps.goalConfig.queue.spawnCap;
    if (this.enqueuesThisRun >= cap.maxEnqueuesPerRun) {
      return {
        ok: false,
        message: `Enqueue refused: reached the per-run limit of ${cap.maxEnqueuesPerRun} new goals.`,
      };
    }
    if (this.store.getSidecar().queue.length >= cap.maxQueueLength) {
      return {
        ok: false,
        message: `Enqueue refused: the goal queue is full (max ${cap.maxQueueLength}).`,
      };
    }
    try {
      this.store.enqueue(objective);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    this.enqueuesThisRun += 1;
    return {
      ok: true,
      message: `Follow-up goal queued. Queue depth: ${this.store.getSidecar().queue.length}.`,
    };
  }

  private onSetGoalBudget(limits: GoalBudgetLimits): UpdateGoalOutcome {
    const g = this.store.setBudget(limits);
    if (!g) {
      return { ok: false, message: "No active goal — start one before setting a budget." };
    }
    const b = g.budgetLimits;
    const parts: string[] = [];
    if (typeof b.turnBudget === "number") parts.push(`turns ${b.turnBudget}`);
    if (typeof b.tokenBudget === "number") parts.push(`tokens ${b.tokenBudget}`);
    if (typeof b.wallClockBudgetMs === "number") parts.push(`wall-clock ${b.wallClockBudgetMs}ms`);
    return {
      ok: true,
      message: `Budget set — ${parts.length > 0 ? parts.join(", ") : "no limits"}.`,
    };
  }
}
