/**
 * Pure rendering helpers shared by TodoPanel and TodoInline.
 * No React, no ANSI codes — callers apply Ink styling.
 */

import type { Todo, TodoStatus, TodoChange } from "./types.js";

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
  const prefix = workspaceDir.endsWith("/") ? workspaceDir : workspaceDir + "/";
  if (filepath.startsWith(prefix)) return filepath.slice(prefix.length);
  return filepath;
}
