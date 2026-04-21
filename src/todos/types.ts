export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Todo {
  content: string;
  status: TodoStatus;
}

export interface TodoEvent {
  type: "todos_updated";
  todos: Todo[];
  timestamp: number;
}

export type TodoEventListener = (todos: Todo[]) => void;
