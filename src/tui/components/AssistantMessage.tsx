/**
 * Displays an assistant message with optional thinking, markdown text, and tool panels.
 */

import React, { useMemo, useRef, useEffect, useState } from "react";
import { Text, Box } from "ink";
import { theme } from "../theme.js";
import { ThinkingIndicator } from "./ThinkingIndicator.js";
import { ToolPanel } from "./ToolPanel.js";
import { MarkdownText } from "./MarkdownText.js";
import type { AssistantMessageData } from "../types.js";

interface AssistantMessageProps {
  message: AssistantMessageData;
  toolDetailExpanded?: boolean;
}

const MD_DEBOUNCE_MS = 150;

export function AssistantMessage({ message, toolDetailExpanded }: AssistantMessageProps) {
  const { textChunks, thinkingChunks, tools, isStreaming } = message;

  // Debounced markdown rendering during streaming
  const rawText = textChunks.join("");
  const [renderedText, setRenderedText] = useState(rawText);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isStreaming) {
      // Final render immediately
      setRenderedText(rawText);
      return;
    }
    // Debounced render during streaming
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setRenderedText(rawText);
    }, MD_DEBOUNCE_MS);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [rawText, isStreaming]);

  const hasThinking = thinkingChunks.length > 0;
  const hasText = renderedText.length > 0;
  const hasTools = tools.length > 0;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="blue"
      paddingX={1}
      marginY={0}
    >
      {hasThinking && (
        <ThinkingIndicator chunks={thinkingChunks} isActive={isStreaming && !hasText} />
      )}
      {hasText && <MarkdownText>{renderedText}</MarkdownText>}
      {hasTools && (
        <Box flexDirection="column" marginTop={hasText ? 1 : 0}>
          {tools.map((tool) => (
            <ToolPanel key={tool.id} tool={tool} expanded={toolDetailExpanded} />
          ))}
          {tools.some((t) => t.status === "running") && (
            <Text dimColor>  (ctrl+t to toggle detail)</Text>
          )}
        </Box>
      )}
      {isStreaming && !hasText && !hasThinking && !hasTools && (
        <Text>{theme.textDim("...")}</Text>
      )}
    </Box>
  );
}
