/**
 * Pure rendering helpers shared by TodoPanel and TodoInline.
 * No React, no ANSI codes — callers apply Ink styling.
 */

import type { Todo, TodoStatus, TodoChange, TodoWriteResult } from "./types.js";

export type StatusIcon = "✓" | "⏵" | "○" | "✗";
export type StatusColor = "green" | "cyan" | "white" | "red";

export function statusIcon(status: TodoStatus): StatusIcon {
  switch (status) {
    case "completed": return "✓";
    case "in_progress": return "⏵";
    case "pending": return "○";
    case "cancelled": return "✗";
  }
}

export function statusColor(status: TodoStatus): StatusColor {
  switch (status) {
    case "completed": return "green";
    case "in_progress": return "cyan";
    case "pending": return "white";
    case "cancelled": return "red";
  }
}

export interface TodoLineFormat {
  icon: StatusIcon;
  color: StatusColor;
  text: string;
  strikethrough: boolean;
  bold: boolean;
  dim: boolean;
}

export function formatTodoLine(todo: Todo): TodoLineFormat {
  return {
    icon: statusIcon(todo.status),
    color: statusColor(todo.status),
    text: todo.content,
    strikethrough: todo.status === "completed" || todo.status === "cancelled",
    bold: todo.status === "in_progress",
    dim: false,
  };
}

export function diffSummary(change: TodoChange): string {
  const parts: string[] = [];
  if (change.added.length > 0) parts.push(`${change.added.length} added`);
  if (change.updated.length > 0) parts.push(`${change.updated.length} changed`);
  if (change.removed.length > 0) parts.push(`${change.removed.length} removed`);
  return parts.join(", ");
}

/**
 * Strip the workspaceDir prefix from a plan filepath for display.
 * Falls back to the absolute path when the prefix doesn't match.
 */
export function formatPlanRelativePath(filepath: string, workspaceDir: string): string {
  const normalizedFilepath = filepath.replace(/\\/g, "/");
  const normalizedWorkspace = workspaceDir.replace(/\\/g, "/");
  const prefix = normalizedWorkspace.endsWith("/") ? normalizedWorkspace : normalizedWorkspace + "/";
  if (normalizedFilepath.startsWith(prefix)) return normalizedFilepath.slice(prefix.length);
  return normalizedFilepath;
}

export interface InlineTodoLine {
  icon: StatusIcon;
  color: StatusColor;
  text: string;
  suffix: string;        // e.g. "(was pending)", "(new)", "(removed)"
  strikethrough: boolean;
  bold: boolean;
}

export type PlanInlineLine =
  | { kind: "success"; icon: "📋"; text: string }
  | { kind: "error"; icon: "⚠"; text: string };

/**
 * Build inline diff lines for a todo_write result.
 * Returns null when noop. Order: removed → updated → added.
 */
export function renderTodoInlineLines(result: TodoWriteResult): InlineTodoLine[] | null {
  if (result.noop) return null;
  const lines: InlineTodoLine[] = [];

  for (const removedTodo of result.change.removed) {
    lines.push({
      icon: statusIcon(removedTodo.status),
      color: "red",
      text: removedTodo.content,
      suffix: "(removed)",
      strikethrough: true,
      bold: false,
    });
  }

  for (const { prev, next } of result.change.updated) {
    lines.push({
      icon: statusIcon(next.status),
      color: statusColor(next.status),
      text: next.content,
      suffix: `(was ${prev.status})`,
      strikethrough: next.status === "completed" || next.status === "cancelled",
      bold: next.status === "in_progress",
    });
  }

  for (const addedTodo of result.change.added) {
    lines.push({
      icon: statusIcon(addedTodo.status),
      color: statusColor(addedTodo.status),
      text: addedTodo.content,
      suffix: "(new)",
      strikethrough: addedTodo.status === "completed" || addedTodo.status === "cancelled",
      bold: addedTodo.status === "in_progress",
    });
  }

  return lines.length > 0 ? lines : null;
}

/**
 * Build a single inline line for a plan tool result.
 * Recognizes success ({filepath, plan_name, version}) and error ({error: "plan_exists", filepath, message}).
 * Returns null for any other shape.
 */
export function renderPlanInlineLine(
  result: unknown,
  workspaceDir: string,
): PlanInlineLine | null {
  if (result == null || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  if (r.error === "plan_exists" && typeof r.filepath === "string") {
    const rel = formatPlanRelativePath(r.filepath, workspaceDir);
    return { kind: "error", icon: "⚠", text: `Plan exists: ${rel} (bump version)` };
  }
  if (typeof r.filepath === "string" && typeof r.plan_name === "string" && typeof r.version === "string") {
    const rel = formatPlanRelativePath(r.filepath, workspaceDir);
    return { kind: "success", icon: "📋", text: `Plan written: ${rel}` };
  }
  return null;
}
