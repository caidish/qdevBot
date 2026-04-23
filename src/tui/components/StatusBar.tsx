/**
 * Status bar showing model, thinking level, session phase, and context usage.
 */

import React, { useState, useEffect } from "react";
import { Text, Box } from "ink";
import { Spinner } from "@inkjs/ui";
import { theme } from "../theme.js";
import type { SessionPhase, ContextUsageTUI } from "../types.js";

interface StatusBarProps {
  phase: SessionPhase;
  mcpStatus?: "connected" | "disconnected";
  backgroundTaskCount?: number;
  activeSubagents?: number;
  contextUsage?: ContextUsageTUI | null;
  isCompacting?: boolean;
  todos?: Array<{ content: string; status: string }>;
}

const DOT_FRAMES = [".", "..", "..."];

/**
 * Format token count for display (e.g., "45k", "1.2M").
 */
function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return `${tokens}`;
}

/**
 * Get color for context usage percentage.
 * Green < warningThreshold, yellow warning..auto, red >= auto.
 */
function usageColor(percent: number): "green" | "yellow" | "red" {
  if (percent >= 90) return "red";
  if (percent >= 70) return "yellow";
  return "green";
}

export function StatusBar({ phase, mcpStatus, backgroundTaskCount, activeSubagents, contextUsage, isCompacting, todos }: StatusBarProps) {
  const [dotIndex, setDotIndex] = useState(0);

  const isActive = phase === "streaming" || phase === "tool_executing";

  useEffect(() => {
    if (!isActive && !isCompacting) {
      setDotIndex(0);
      return;
    }
    const timer = setInterval(() => {
      setDotIndex((i) => (i + 1) % DOT_FRAMES.length);
    }, 500);
    return () => clearInterval(timer);
  }, [isActive, isCompacting]);

  function renderPhase() {
    if (isCompacting) {
      return (
        <Box>
          <Spinner label="" />
          <Text>{theme.statusActive("compacting" + DOT_FRAMES[dotIndex])}</Text>
        </Box>
      );
    }
    switch (phase) {
      case "ready":
        return <Text>{theme.statusReady("ready")}</Text>;
      case "streaming":
        return (
          <Box>
            <Spinner label="" />
            <Text>{theme.statusActive("responding" + DOT_FRAMES[dotIndex])}</Text>
          </Box>
        );
      case "tool_executing":
        return (
          <Box>
            <Spinner label="" />
            <Text>{theme.statusActive("running tool...")}</Text>
          </Box>
        );
      default:
        return <Text>{theme.statusPhase(phaseLabel(phase))}</Text>;
    }
  }

  return (
    <Box marginTop={0}>
      <Box width={2} flexShrink={0}>
        <Text>
          {mcpStatus === "connected"
            ? <Text color="green">{"\u25CF"}</Text>
            : mcpStatus === "disconnected"
              ? <Text color="red">{"\u25CF"}</Text>
              : <Text>{" "}</Text>}
        </Text>
      </Box>
      <Box flexGrow={1}>
        <Text>{theme.statusModel("qdevBot")}</Text>
        <Text>{theme.separator(" | ")}</Text>
        {renderPhase()}
        {todos && todos.length > 0 && (() => {
          const counts = { completed: 0, in_progress: 0, pending: 0 };
          for (const t of todos) {
            if (t.status === "completed") counts.completed++;
            else if (t.status === "in_progress") counts.in_progress++;
            else if (t.status === "pending") counts.pending++;
          }
          if (counts.completed + counts.in_progress + counts.pending === 0) return null;
          return (
            <Text>
              {theme.separator(" | ")}
              <Text color="green">✓ {counts.completed}</Text>
              <Text>  </Text>
              <Text color="cyan">⏵ {counts.in_progress}</Text>
              <Text>  </Text>
              <Text color="white">○ {counts.pending}</Text>
            </Text>
          );
        })()}
        {activeSubagents != null && activeSubagents > 0 && (
          <Text>{theme.separator(" | ")}<Text color="magenta">{activeSubagents} sub</Text></Text>
        )}
        {backgroundTaskCount != null && backgroundTaskCount > 0 && (
          <Text>{theme.separator(" | ")}<Text color="cyan">{backgroundTaskCount} bg</Text></Text>
        )}
        {contextUsage && (
          <Text>
            {theme.separator(" | ")}
            <Text color={usageColor(contextUsage.percent)}>
              ctx: {formatTokenCount(contextUsage.tokens)}/{formatTokenCount(contextUsage.contextWindow)} ({Math.round(contextUsage.percent)}%)
            </Text>
          </Text>
        )}
      </Box>
    </Box>
  );
}

function phaseLabel(phase: SessionPhase): string {
  switch (phase) {
    case "initializing": return "starting...";
    case "ready": return "ready";
    case "streaming": return "responding...";
    case "tool_executing": return "running tool...";
    case "error": return "error";
    case "disposed": return "disconnected";
  }
}
