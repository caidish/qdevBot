export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Todo {
  /** Unique key for this todo. Re-using a content string updates the existing entry. */
  content: string;
  status: TodoStatus;
}

export type TodoEventListener = (todos: Todo[]) => void;
