/**
 * BackgroundTaskManager — manages background tool execution lifecycle.
 * In-memory store with auto-incrementing IDs and event notification.
 */

import type {
  BackgroundTask,
  BackgroundTaskStatus,
  BackgroundTaskSummary,
  BackgroundEvent,
  BackgroundEventListener,
  BackgroundTriggerReason,
} from "./types.js";

export interface CreateTaskOptions {
  toolCallId: string;
  toolName: string;
  args: unknown;
  triggerReason: BackgroundTriggerReason;
  /** Cancels the detached execution itself, not just its visible task state. */
  abortExecution?: () => void;
  /** Settles only after the detached execution itself has exited. */
  executionSettled?: Promise<void>;
}

export interface BackgroundCancellationResult {
  requestedIds: string[];
  remainingIds: string[];
}

export class BackgroundTaskManager {
  private tasks = new Map<string, BackgroundTask>();
  private counter = 0;
  private listeners = new Set<BackgroundEventListener>();
  private pendingNotifications: BackgroundTask[] = [];
  private readonly abortExecutions = new Map<string, () => void>();
  private readonly executionSettlements = new Map<string, Promise<void>>();

  /** Create a new background task and emit "created" event. */
  create(opts: CreateTaskOptions): BackgroundTask {
    const id = `bg-${String(++this.counter).padStart(3, "0")}`;
    const task: BackgroundTask = {
      id,
      toolCallId: opts.toolCallId,
      toolName: opts.toolName,
      args: opts.args,
      status: "running",
      triggerReason: opts.triggerReason,
      startedAt: Date.now(),
    };
    this.tasks.set(id, task);
    if (opts.abortExecution) this.abortExecutions.set(id, opts.abortExecution);
    if (opts.executionSettled) {
      const settlement = opts.executionSettled.then(
        () => undefined,
        () => undefined,
      );
      this.executionSettlements.set(id, settlement);
      void settlement.then(() => {
        if (this.executionSettlements.get(id) === settlement) {
          this.executionSettlements.delete(id);
        }
      });
    }
    this.emit({ type: "created", task });
    return task;
  }

  /** Mark a task as completed with its result. */
  complete(id: string, result: unknown, isError = false): void {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") return;

    task.status = isError ? "error" : "completed";
    task.result = result;
    task.isError = isError;
    task.completedAt = Date.now();
    this.abortExecutions.delete(id);

    this.pendingNotifications.push(task);
    this.emit({ type: "completed", task });
  }

  /** Cancel a running task. */
  cancel(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") return false;

    const abortExecution = this.abortExecutions.get(id);
    this.abortExecutions.delete(id);
    try {
      abortExecution?.();
    } catch {
      // Cancellation state must still reconcile even if a third-party abort
      // callback is faulty. The caller can diagnose the execution separately.
    }
    task.status = "cancelled";
    task.completedAt = Date.now();
    this.emit({ type: "cancelled", task });
    return true;
  }

  /** Cancel all running tasks. */
  cancelAll(): string[] {
    const cancelled: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.status === "running") {
        if (this.cancel(task.id)) cancelled.push(task.id);
      }
    }
    return cancelled;
  }

  /**
   * Request cancellation for every running task and wait for the detached
   * executions themselves to exit. Tasks without settlement evidence, or
   * executions that outlive the deadline, are reported as remaining.
   */
  async cancelAllAndWait(timeoutMs: number): Promise<BackgroundCancellationResult> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new Error("Background cancellation timeout must be an integer between 1 and 60000 milliseconds.");
    }

    const requestedIds = this.getRunning().map((task) => task.id);
    const remaining = new Set(requestedIds);
    const observedSettlements: Promise<void>[] = [];

    for (const id of requestedIds) {
      const settlement = this.executionSettlements.get(id);
      if (settlement) {
        observedSettlements.push(settlement.then(() => {
          remaining.delete(id);
        }));
      }
    }

    this.cancelAll();
    if (remaining.size === 0) return { requestedIds, remainingIds: [] };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([Promise.all(observedSettlements).then(() => undefined), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    return {
      requestedIds,
      remainingIds: requestedIds.filter((id) => remaining.has(id)),
    };
  }

  /** Get a task by ID. */
  get(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  /** Get all tasks. */
  getAll(): BackgroundTask[] {
    return Array.from(this.tasks.values());
  }

  /** Get all tasks with status "running". */
  getRunning(): BackgroundTask[] {
    return this.getAll().filter((t) => t.status === "running");
  }

  /** Get summary list for all tasks. */
  getSummaries(): BackgroundTaskSummary[] {
    return this.getAll().map((t) => ({
      id: t.id,
      toolName: t.toolName,
      status: t.status,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      durationMs: t.completedAt ? t.completedAt - t.startedAt : undefined,
    }));
  }

  /** Drain completed notifications since last drain. Returns tasks and clears buffer. */
  drainNotifications(): BackgroundTask[] {
    const drained = [...this.pendingNotifications];
    this.pendingNotifications = [];
    return drained;
  }

  /** Subscribe to background events. Returns unsubscribe function. */
  subscribe(listener: BackgroundEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Wait for a specific task to complete. Resolves immediately if already done. */
  waitFor(id: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<BackgroundTask | undefined> {
    const task = this.tasks.get(id);
    if (!task) return Promise.resolve(undefined);
    if (task.status !== "running") return Promise.resolve(task);
    if (signal?.aborted) return Promise.resolve(task);

    return new Promise<BackgroundTask | undefined>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const unsub = this.subscribe((event) => {
        if (event.task.id === id && event.type !== "created") {
          cleanup();
          resolve(event.task);
        }
      });

      function cleanup() {
        unsub();
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }

      const onAbort = () => {
        cleanup();
        resolve(task);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        cleanup();
        resolve(task); // Return current state on timeout
      }, timeoutMs);
    });
  }

  /** Clear all listeners and tasks. For cleanup on dispose. */
  dispose(): void {
    this.cancelAll();
    this.abortExecutions.clear();
    this.executionSettlements.clear();
    this.listeners.clear();
    this.pendingNotifications = [];
  }

  private emit(event: BackgroundEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Swallow listener errors
      }
    }
  }
}
