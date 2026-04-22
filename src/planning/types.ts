export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Todo {
  /** Unique key for this todo. Re-using a content string updates the existing entry. */
  content: string;
  status: TodoStatus;
}

export type TodoEventListener = (todos: Todo[]) => void;

/** Diff between two todo list snapshots, computed by TodoManager.upsertWithDiff. */
export interface TodoChange {
  added: Todo[];
  updated: Array<{ prev: Todo; next: Todo }>;
  removed: Todo[];
}

/** Return shape of TodoManager.upsertWithDiff and the todo_write tool result. */
export interface TodoWriteResult {
  before: Todo[];
  after: Todo[];
  change: TodoChange;
  /** True when no items were added, updated, or removed. */
  noop: boolean;
}

/** Configuration for the planning system. */
export interface PlanningConfig {
  pendingReminderEnabled: boolean;
}
