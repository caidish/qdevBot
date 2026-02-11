/**
 * Displays a tool execution.
 * Compact mode (default): single line like "bash("echo test") (2.3s)"
 * Expanded mode (ctrl+t): full args + result output.
 */

import React, { useMemo } from "react";
import { Text, Box } from "ink";
import { Spinner } from "@inkjs/ui";
import figures from "figures";
import cliTruncate from "cli-truncate";
import { theme } from "../theme.js";
import type { ToolExecution } from "../types.js";

interface ToolPanelProps {
  tool: ToolExecution;
  expanded?: boolean;
}

const MAX_RESULT_LINES = 8;

/**
 * Build a concise one-line summary like: bash("echo test")
 */
function compactSummary(tool: ToolExecution, maxWidth: number): string {
  const name = tool.toolName;
  const args = tool.args;

  // Extract the most meaningful single arg value
  let argSnippet = "";
  if (args != null && typeof args === "object" && !Array.isArray(args)) {
    const obj = args as Record<string, unknown>;
    // Pick the first string-valued key (command, path, pattern, query, etc.)
    for (const val of Object.values(obj)) {
      if (typeof val === "string") {
        argSnippet = val;
        break;
      }
    }
    // Fallback: JSON if no string value found
    if (!argSnippet) {
      try {
        argSnippet = JSON.stringify(args);
      } catch {
        argSnippet = String(args);
      }
    }
  } else if (typeof args === "string") {
    argSnippet = args;
  }

  // Format: name("argSnippet")
  const overhead = name.length + 4; // name + '("' + '")'
  const available = maxWidth - overhead;
  if (argSnippet && available > 3) {
    const truncated = argSnippet.length > available
      ? argSnippet.slice(0, available - 1) + "\u2026"
      : argSnippet;
    return `${name}("${truncated}")`;
  }
  return name;
}

function formatArgs(args: unknown): string {
  if (args == null) return "";
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function formatResult(result: unknown): string {
  if (result == null) return "";
  const s = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  const lines = s.split("\n");
  if (lines.length <= MAX_RESULT_LINES * 2) return s;
  const head = lines.slice(0, MAX_RESULT_LINES).join("\n");
  const tail = lines.slice(-MAX_RESULT_LINES).join("\n");
  return `${head}\n  ... ${lines.length - MAX_RESULT_LINES * 2} lines hidden ...\n${tail}`;
}

function formatDuration(tool: ToolExecution): string {
  if (!tool.endTime) return "";
  const ms = tool.endTime - tool.startTime;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ToolPanel({ tool, expanded }: ToolPanelProps) {
  const cols = process.stdout.columns || 80;

  const statusIcon = useMemo(() => {
    switch (tool.status) {
      case "running":
        return <Spinner label="" />;
      case "completed":
        return <Text>{theme.toolSuccess(figures.tick)}</Text>;
      case "error":
        return <Text>{theme.toolError(figures.cross)}</Text>;
    }
  }, [tool.status]);

  const duration = formatDuration(tool);
  const durationSuffix = duration ? ` (${duration})` : "";

  // ── Compact view (default) ──
  if (!expanded) {
    const summary = compactSummary(tool, cols - 10);
    const line = summary + durationSuffix;
    return (
      <Box>
        {statusIcon}
        <Text> </Text>
        <Text>{tool.status === "error" ? theme.toolError(line) : theme.toolName(line)}</Text>
      </Box>
    );
  }

  // ── Expanded view ──
  const headerText = `${tool.toolName}${durationSuffix}`;
  const argsStr = formatArgs(tool.args);

  return (
    <Box flexDirection="column" marginY={0}>
      <Box>
        {statusIcon}
        <Text> </Text>
        <Text>{tool.status === "error" ? theme.toolError(headerText) : theme.toolName(headerText)}</Text>
      </Box>
      {argsStr && (
        <Box marginLeft={3}>
          <Text>{theme.toolArgs(cliTruncate(argsStr, cols - 6))}</Text>
        </Box>
      )}
      {tool.status !== "running" && tool.result != null && (
        <Box marginLeft={3}>
          <Text>{theme.muted(cliTruncate(formatResult(tool.result), cols - 6))}</Text>
        </Box>
      )}
    </Box>
  );
}
