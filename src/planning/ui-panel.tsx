/**
 * TodoPanel — persistent panel above the input box, listing the session todos.
 * Two modes: expanded (full list) and collapsed (single-line summary).
 * Excludes cancelled items from both display and counts.
 */

import React from "react";
import { Box, Text } from "ink";
import { formatTodoLine } from "./render.js";
import type { Todo, TodoStatus } from "./types.js";

interface TodoPanelProps {
  todos: Array<{ content: string; status: string }>;
  collapsed: boolean;
}

function visibleTodos(todos: Array<{ content: string; status: string }>): Todo[] {
  return todos
    .filter((t) => t.status !== "cancelled")
    .map((t) => ({ content: t.content, status: t.status as TodoStatus }));
}

export function TodoPanel({ todos, collapsed }: TodoPanelProps) {
  const visible = visibleTodos(todos);
  if (visible.length === 0) return null;

  if (collapsed) {
    const counts = { completed: 0, in_progress: 0, pending: 0 };
    for (const t of visible) {
      if (t.status === "completed") counts.completed++;
      else if (t.status === "in_progress") counts.in_progress++;
      else if (t.status === "pending") counts.pending++;
    }
    return (
      <Box>
        <Text color="gray">─── todos: </Text>
        <Text color="green">✓ {counts.completed}</Text>
        <Text color="gray">  </Text>
        <Text color="cyan">⏵ {counts.in_progress}</Text>
        <Text color="gray">  </Text>
        <Text color="white">○ {counts.pending}</Text>
        <Text color="gray"> (ctrl+\ to expand) ───</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text color="gray">─── todos ({visible.length}) ──────────</Text>
      {visible.map((todo) => {
        const f = formatTodoLine(todo);
        return (
          <Box key={todo.content}>
            <Text>  </Text>
            <Text color={f.color} bold={f.bold} strikethrough={f.strikethrough}>
              {f.icon} {f.text}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
