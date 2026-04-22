/**
 * Compaction integration for the planning system.
 * extractTodosBlock writes the <todos>...</todos> XML body verbatim to compaction/todos.md.
 * restoreFromCompaction reads compaction/todos.md and replaces the manager's state.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { TodoManager } from "./manager.js";
import type { Todo, TodoStatus } from "./types.js";

/**
 * Write the body of a <todos> compaction block to compaction/todos.md.
 * Caller has already extracted the inner content of the XML tag.
 */
export function extractTodosBlock(content: string, workspaceDir: string): void {
  const compactionDir = join(workspaceDir, "compaction");
  mkdirSync(compactionDir, { recursive: true });
  writeFileSync(join(compactionDir, "todos.md"), content, "utf-8");
}

/**
 * Read compaction/todos.md and restore entries into the given manager.
 * Each line should match `- [status] content` where status is one of
 * pending|in_progress|completed. Cancelled todos are not stored across compaction.
 * No-op when the file is absent.
 */
export function restoreFromCompaction(workspaceDir: string, manager: TodoManager): void {
  const filePath = join(workspaceDir, "compaction", "todos.md");
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, "utf-8");
  const todos: Todo[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^- \[(pending|in_progress|completed)\]\s+(.+)$/);
    if (m) todos.push({ status: m[1] as TodoStatus, content: m[2].trim() });
  }
  if (todos.length > 0) manager.replaceAll(todos);
}
