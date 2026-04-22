/**
 * PlanInline — single-line toast for a plan tool result.
 * Mounted by ToolPanel.tsx for case "plan".
 * Returns null when the result doesn't match the expected success/error shapes.
 */

import React from "react";
import { Box, Text } from "ink";
import { renderPlanInlineLine } from "./render.js";
import type { ToolExecution } from "../tui/types.js";

interface PlanInlineProps {
  tool: ToolExecution;
  workspaceDir: string;
}

function parseResult(tool: ToolExecution): unknown {
  const r = tool.result;
  if (r == null || typeof r !== "object") return null;
  const obj = r as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return null;
  for (const item of obj.content as Array<Record<string, unknown>>) {
    if (item.type === "text" && typeof item.text === "string") {
      try {
        return JSON.parse(item.text);
      } catch {
        // not JSON
      }
    }
  }
  return null;
}

export function PlanInline({ tool, workspaceDir }: PlanInlineProps) {
  const parsed = parseResult(tool);
  const line = renderPlanInlineLine(parsed, workspaceDir);
  if (!line) return null;

  const color = line.kind === "success" ? "cyan" : "red";

  return (
    <Box marginLeft={3}>
      <Text color="gray">⎿  </Text>
      <Text color={color}>
        {line.icon} {line.text}
      </Text>
    </Box>
  );
}
