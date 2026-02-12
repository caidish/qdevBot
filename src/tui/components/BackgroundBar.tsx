/**
 * BackgroundBar — interactive panel for background tasks.
 * Collapsed: shows a hint line with task count.
 * Expanded (Ctrl+G): navigable list with live elapsed timers.
 * k = kill selected task, m = ask agent to attach (wait) for selected task.
 * Hidden entirely when no background tasks exist.
 */

import React, { useState, useEffect } from "react";
import { Box, Text, useInput } from "ink";
import chalk from "chalk";
import type { BackgroundTaskSummaryTUI } from "../types.js";

interface BackgroundBarProps {
  active: boolean;
  tasks: BackgroundTaskSummaryTUI[];
  onExit: () => void;
  focused?: boolean;
  onKill?: (taskId: string) => void;
  onAttach?: (taskId: string) => void;
}

function formatElapsed(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return `${mins}m${remSecs > 0 ? `${remSecs}s` : ""}`;
}

export function BackgroundBar({ active, tasks, onExit, focused, onKill, onAttach }: BackgroundBarProps) {
  const [now, setNow] = useState(Date.now());
  const [selectedIndex, setSelectedIndex] = useState(0);

  const hasRunning = tasks.some((t) => t.status === "running");

  // Tick every second while any task is running
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  // Reset selection when opening
  useEffect(() => {
    if (active) setSelectedIndex(0);
  }, [active]);

  useInput(
    (_input, key) => {
      if (key.escape) {
        onExit();
        return;
      }
      if (key.upArrow) {
        setSelectedIndex((prev) => (prev - 1 + tasks.length) % tasks.length);
        return;
      }
      if (key.downArrow) {
        setSelectedIndex((prev) => (prev + 1) % tasks.length);
        return;
      }
      // k = kill selected running task
      if (_input === "k" && !key.ctrl && !key.meta) {
        const task = tasks[selectedIndex];
        if (task && task.status === "running" && onKill) {
          onKill(task.id);
        }
        return;
      }
      // m = ask agent to attach (wait) for selected task
      if (_input === "m" && !key.ctrl && !key.meta) {
        const task = tasks[selectedIndex];
        if (task && onAttach) {
          onAttach(task.id);
        }
        return;
      }
    },
    { isActive: active },
  );

  // Hidden when no tasks
  if (tasks.length === 0) return null;

  // Collapsed state — summary hint
  if (!active) {
    const runningCount = tasks.filter((t) => t.status === "running").length;
    const doneCount = tasks.filter((t) => t.status !== "running").length;
    const parts: string[] = [];
    if (runningCount > 0) parts.push(`${runningCount} running`);
    if (doneCount > 0) parts.push(`${doneCount} done`);
    return (
      <Box>
        <Box width={2} flexShrink={0}>
          <Text>{focused ? chalk.cyan.bold("> ") : <Text color="cyan">{"\u21E1"}</Text>}</Text>
        </Box>
        <Box flexGrow={1}>
          <Text dimColor={!focused} bold={focused}>Background  {parts.join(", ")}  {chalk.dim("ctrl+g")}</Text>
        </Box>
      </Box>
    );
  }

  // Expanded state — bordered task list
  return (
    <Box
      borderStyle="single"
      borderColor="cyan"
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <Text>{chalk.cyan.bold("Background Tasks")} <Text dimColor>{"\u2191\u2193 navigate  k kill  m attach  esc close"}</Text></Text>
      {tasks.map((task, i) => {
        const isSelected = i === selectedIndex;
        const elapsed = formatElapsed((task.status === "running" ? now : Date.now()) - task.startedAt);
        let statusText: string;
        let statusColor: string;
        if (task.status === "running") {
          statusText = "running";
          statusColor = "yellow";
        } else if (task.status === "completed") {
          statusText = "done";
          statusColor = "green";
        } else {
          statusText = task.status;
          statusColor = "red";
        }
        const prefix = isSelected ? chalk.cyan.bold("> ") : "  ";
        const idStr = isSelected ? chalk.cyan.bold(task.id) : chalk.cyan(task.id);
        return (
          <Box key={task.id}>
            <Text>
              {prefix}
              {idStr}
              {"  "}
              {chalk.dim(task.toolName)}
              {"  "}
              <Text color={statusColor}>{statusText}</Text>
              {"  "}
              {chalk.dim(elapsed)}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
