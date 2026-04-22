/**
 * TodoInline — diff-only render of a todo_write tool result.
 * Mounted by ToolPanel.tsx for case "todo_write".
 * Returns null for noop or unparseable results so the parent can fall through.
 */

import React from "react";
import { Box, Text } from "ink";
import { renderTodoInlineLines } from "./render.js";
import type { TodoWriteResult } from "./types.js";
import type { ToolExecution } from "../tui/types.js";

interface TodoInlineProps {
  tool: ToolExecution;
}

function parseResult(tool: ToolExecution): TodoWriteResult | null {
  const r = tool.result;
  if (r == null || typeof r !== "object") return null;
  const obj = r as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return null;
  for (const item of obj.content as Array<Record<string, unknown>>) {
    if (item.type === "text" && typeof item.text === "string") {
      try {
        const parsed = JSON.parse(item.text);
        if (parsed && typeof parsed === "object" && "before" in parsed && "after" in parsed && "change" in parsed) {
          return parsed as TodoWriteResult;
        }
      } catch {
        // not JSON
      }
    }
  }
  return null;
}

export function TodoInline({ tool }: TodoInlineProps) {
  const parsed = parseResult(tool);
  if (!parsed) return null;
  const lines = renderTodoInlineLines(parsed);
  if (!lines || lines.length === 0) return null;

  return (
    <Box flexDirection="column" marginLeft={3}>
      {lines.map((line, i) => (
        <Box key={i}>
          <Text color="gray">⎿  </Text>
          <Text color={line.color} bold={line.bold} strikethrough={line.strikethrough}>
            {line.icon} {line.text}
          </Text>
          <Text color="gray">  {line.suffix}</Text>
        </Box>
      ))}
    </Box>
  );
}
