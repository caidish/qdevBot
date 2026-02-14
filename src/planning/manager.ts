/**
 * PlanManager — tracks plan mode state and manages plan files on disk.
 * Event-driven design (like BackgroundTaskManager) for TUI integration.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type {
  Plan,
  PlanStatus,
  PlanTask,
  PlanEvent,
  PlanEventListener,
} from "./types.js";

export class PlanManager {
  private _inPlanMode = false;
  private _currentPlan: Plan | null = null;
  private _plansDir: string;
  private _listeners: PlanEventListener[] = [];

  constructor(workspaceDir: string) {
    this._plansDir = join(workspaceDir, "plans");
  }

  /** Whether the agent is currently in plan mode. */
  get inPlanMode(): boolean {
    return this._inPlanMode;
  }

  /** The current active plan, if any. */
  get currentPlan(): Plan | null {
    return this._currentPlan;
  }

  /** Directory where plan files are stored. */
  get plansDir(): string {
    return this._plansDir;
  }

  /**
   * Enter plan mode. Creates a new plan file on disk.
   * Returns the created plan.
   */
  enterPlanMode(task: string, title?: string): Plan {
    if (!existsSync(this._plansDir)) {
      mkdirSync(this._plansDir, { recursive: true });
    }

    const planId = `plan-${Date.now()}`;
    const planTitle = title || this._deriveTitle(task);
    const filePath = join(this._plansDir, `${planId}.md`);

    const plan: Plan = {
      id: planId,
      title: planTitle,
      task,
      status: "active",
      tasks: [],
      filePath,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Write initial plan file
    const content = this._buildPlanFileContent(plan);
    writeFileSync(filePath, content, "utf-8");

    this._currentPlan = plan;
    this._inPlanMode = true;
    this._emit({ type: "plan_mode_entered", planId: plan.id, timestamp: Date.now() });

    return plan;
  }

  /**
   * Exit plan mode. Optionally marks the plan as approved or abandoned.
   */
  exitPlanMode(approved: boolean = true): Plan | null {
    if (!this._inPlanMode || !this._currentPlan) return null;

    const plan = this._currentPlan;
    plan.status = approved ? "approved" : "abandoned";
    plan.updatedAt = Date.now();

    // Update plan file on disk
    this._writePlanFile(plan);

    this._inPlanMode = false;
    this._emit({ type: "plan_mode_exited", planId: plan.id, timestamp: Date.now() });

    return plan;
  }

  /**
   * Re-enter plan mode with the most recent plan (for revision).
   * Reactivates the plan and removes the status marker from the file.
   * Returns the plan, or null if no previous plan exists.
   */
  reenterPlanMode(): Plan | null {
    if (this._inPlanMode) return this._currentPlan;
    if (!this._currentPlan) return null;

    this._currentPlan.status = "active";
    this._currentPlan.updatedAt = Date.now();
    this._inPlanMode = true;

    // Remove status marker from plan file
    this._writePlanFile(this._currentPlan);

    this._emit({ type: "plan_mode_entered", planId: this._currentPlan.id, timestamp: Date.now() });
    return this._currentPlan;
  }

  /**
   * Update the current plan's tasks.
   */
  updatePlanTasks(tasks: PlanTask[]): void {
    if (!this._currentPlan) return;
    this._currentPlan.tasks = tasks;
    this._currentPlan.updatedAt = Date.now();
    this._writePlanFile(this._currentPlan);
    this._emit({ type: "plan_updated", planId: this._currentPlan.id, timestamp: Date.now() });
  }

  /**
   * Read the current plan file content from disk.
   * Returns null if no plan file exists.
   */
  readPlanFile(): string | null {
    if (!this._currentPlan) return null;
    if (!existsSync(this._currentPlan.filePath)) return null;
    return readFileSync(this._currentPlan.filePath, "utf-8");
  }

  /**
   * Write arbitrary content to the current plan file.
   * Used by the agent to update the plan during plan mode.
   */
  writePlanContent(content: string): void {
    if (!this._currentPlan) return;
    writeFileSync(this._currentPlan.filePath, content, "utf-8");
    this._currentPlan.updatedAt = Date.now();
    this._emit({ type: "plan_updated", planId: this._currentPlan.id, timestamp: Date.now() });
  }

  /** Subscribe to plan events. Returns an unsubscribe function. */
  subscribe(listener: PlanEventListener): () => void {
    this._listeners.push(listener);
    return () => {
      this._listeners = this._listeners.filter((l) => l !== listener);
    };
  }

  private _emit(event: PlanEvent): void {
    for (const listener of this._listeners) {
      try {
        listener(event);
      } catch {
        // Swallow listener errors
      }
    }
  }

  private _deriveTitle(task: string): string {
    // Take first sentence or first 60 chars
    const firstSentence = task.split(/[.!?\n]/)[0].trim();
    if (firstSentence.length <= 60) return firstSentence;
    return firstSentence.slice(0, 57) + "...";
  }

  private _buildPlanFileContent(plan: Plan): string {
    const lines = [
      `# ${plan.title}`,
      "",
      "## Task",
      plan.task,
      "",
      "## Plan",
      "",
      "<!-- The agent will fill in the plan during plan mode -->",
      "",
      "## Tasks",
      "",
      "<!-- Checklist of implementation tasks -->",
      "",
    ];
    return lines.join("\n");
  }

  private _writePlanFile(plan: Plan): void {
    if (!existsSync(plan.filePath)) {
      // File was deleted externally, recreate
      const content = this._buildPlanFileContent(plan);
      writeFileSync(plan.filePath, content, "utf-8");
      return;
    }

    // Read current file content and update the status marker
    let content = readFileSync(plan.filePath, "utf-8");

    // Add/update status at the top if plan is no longer active
    if (plan.status !== "active") {
      const statusLine = `> Status: **${plan.status}**\n`;
      if (content.startsWith("> Status:")) {
        content = content.replace(/^> Status:.*\n/, statusLine);
      } else {
        content = statusLine + "\n" + content;
      }
      writeFileSync(plan.filePath, content, "utf-8");
    } else if (content.startsWith("> Status:")) {
      // Re-entering active mode — remove the status line
      content = content.replace(/^> Status:.*\n\n?/, "");
      writeFileSync(plan.filePath, content, "utf-8");
    }
  }
}
