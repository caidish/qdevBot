/**
 * Planning module facade.
 *
 * NOTE: This module includes its own React (.tsx) UI components in
 * `ui-panel.tsx`, `ui-inline.tsx`, and `ui-plan-inline.tsx`. This deliberately
 * diverges from the convention that all TUI components live in
 * `src/tui/components/` — the planning system is intentionally self-contained
 * so that it can be reasoned about as a single unit.
 */

import { TodoManager } from "./manager.js";
import { createPendingTodosTransform } from "./transform.js";
import { createTodoWriteTool } from "./tool-todo-write.js";
import { createTodoReadTool } from "./tool-todo-read.js";
import { createPlanTool } from "./tool-plan.js";
import { extractTodosBlock, restoreFromCompaction } from "./compaction.js";
import { TodoStore } from "./store.js";
import type { PlanningConfig } from "./types.js";

export interface CreatePlanningSystemOptions {
  workspaceDir: string;
  config: PlanningConfig;
  persistence?: {
    sessionId: string;
    todosDir: string;
  };
}

export function createPlanningSystem(opts: CreatePlanningSystemOptions) {
  const manager = new TodoManager();
  if (opts.persistence) {
    manager.attachPersistence(new TodoStore(opts.persistence.sessionId, {
      todosDir: opts.persistence.todosDir,
    }));
  }
  const tools = {
    todo_write: createTodoWriteTool(manager),
    todo_read: createTodoReadTool(manager),
    plan: createPlanTool(opts.workspaceDir),
  };
  const transform = createPendingTodosTransform(manager, { enabled: opts.config.pendingReminderEnabled });
  const compaction = {
    restore: () => restoreFromCompaction(opts.workspaceDir, manager),
    extract: (content: string) => extractTodosBlock(content, opts.workspaceDir),
  };
  return { manager, tools, transform, compaction };
}

// Existing exports kept for callers that don't use the facade (tests, etc.)
export { TodoManager } from "./manager.js";
export { TodoStore } from "./store.js";
export type {
  Todo,
  TodoStatus,
  TodoEventListener,
  TodoChange,
  TodoWriteResult,
  PlanningConfig,
} from "./types.js";
export { createPendingTodosTransform } from "./transform.js";
export { createTodoWriteTool } from "./tool-todo-write.js";
export { createTodoReadTool } from "./tool-todo-read.js";
export { createPlanTool } from "./tool-plan.js";
export { extractTodosBlock, restoreFromCompaction } from "./compaction.js";
export { TodoPanel } from "./ui-panel.js";
export { TodoInline } from "./ui-inline.js";
export { PlanInline } from "./ui-plan-inline.js";
