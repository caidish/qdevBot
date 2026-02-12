/**
 * Displays an assistant message as ordered segments (thinking, text, tools)
 * in chronological order for turn-based rendering.
 *
 * Non-streaming mode: segments render only when complete (next segment started
 * or AGENT_END). The active (last) segment shows a placeholder while buffering.
 */

import React from "react";
import { Text, Box } from "ink";
import { Spinner } from "@inkjs/ui";
import { theme } from "../theme.js";
import { ThinkingIndicator } from "./ThinkingIndicator.js";
import { ToolPanel } from "./ToolPanel.js";
import { MarkdownText } from "./MarkdownText.js";
import type { AssistantMessageData, AssistantSegment } from "../types.js";

interface AssistantMessageProps {
  message: AssistantMessageData;
  toolDetailExpanded?: boolean;
}

const PHYSICS_FORMULAS = [
  "E = mc\u00B2",
  "F = ma",
  "\u0394x\u0394p \u2265 \u210F/2",
  "\u03C8 = \u03A3c\u2099\u03C6\u2099",
  "\u2207\u00B7E = \u03C1/\u03B5\u2080",
  "\u2207\u00D7B = \u03BC\u2080J",
  "S = k\u0042 ln \u03A9",
  "E = \u210F\u03C9",
  "PV = nRT",
  "V = IR",
  "H|\u03C8\u27E9 = E|\u03C8\u27E9",
  "\u03C4 = RC",
  "\u03BB = h/p",
  "\u03A6 = BA cos \u03B8",
  "\u2202\u03C8/\u2202t = \u2212iH\u03C8/\u210F",
];

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function pickFormula(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return PHYSICS_FORMULAS[Math.abs(hash) % PHYSICS_FORMULAS.length];
}

export function AssistantMessage({ message, toolDetailExpanded }: AssistantMessageProps) {
  const { segments, isStreaming } = message;

  const hasAnyRunningTool = segments.some(
    (seg) => seg.type === "tool" && seg.tool.status === "running"
  );

  const showFooter = !isStreaming && message.startedAt != null && message.completedAt != null;

  return (
    <Box marginY={0}>
      <Box width={2} flexShrink={0}>
        <Text>{theme.primary("❯")}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1}>
        {segments.length === 0 && isStreaming && (
          <Text>{theme.textDim("...")}</Text>
        )}
        {segments.map((seg, i) => {
          const key = segmentKey(seg, i);
          const isLastSegment = i === segments.length - 1;
          const isActive = isStreaming && isLastSegment;

          switch (seg.type) {
            case "thinking":
              if (isActive) {
                return (
                  <Box key={key}>
                    <Spinner label="" />
                    <Text>{theme.thinking(" thinking")}</Text>
                  </Box>
                );
              }
              return (
                <Box key={key} flexDirection="column">
                  <Text dimColor>thinking</Text>
                  <ThinkingIndicator
                    chunks={seg.chunks}
                    isActive={false}
                  />
                </Box>
              );

            case "text":
              if (isActive) {
                return <Text key={key}>{theme.textDim("...")}</Text>;
              }
              return (
                <Box key={key} flexDirection="column">
                  <MarkdownText indent={2}>{seg.chunks.join("")}</MarkdownText>
                </Box>
              );

            case "tool":
              return (
                <ToolPanel
                  key={key}
                  tool={seg.tool}
                  expanded={toolDetailExpanded}
                />
              );
          }
        })}
        {hasAnyRunningTool && (
          <Text dimColor>(ctrl+t to toggle detail)</Text>
        )}
        {showFooter && (
          <Text dimColor>{"  * "}{pickFormula(message.id)}{" for "}{formatDuration(message.completedAt! - message.startedAt!)}</Text>
        )}
      </Box>
    </Box>
  );
}

function segmentKey(seg: AssistantSegment, index: number): string {
  switch (seg.type) {
    case "thinking":
      return `thinking-${index}`;
    case "text":
      return `text-${index}`;
    case "tool":
      return `tool-${seg.tool.id}`;
  }
}
