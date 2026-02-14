/**
 * Displays the message history using Ink's Static for completed messages,
 * plus a live streaming message at the bottom.
 */

import React from "react";
import { Box } from "ink";
import { UserMessage } from "./UserMessage.js";
import { AssistantMessage } from "./AssistantMessage.js";
import { SystemMessage } from "./SystemMessage.js";
import type { MessageData, AssistantMessageData } from "../types.js";

interface MessageListProps {
  messages: MessageData[];
  currentStreaming: AssistantMessageData | null;
  toolDetailExpanded?: boolean;
  thinkingExpanded?: boolean;
}

export function MessageList({ messages, currentStreaming, toolDetailExpanded, thinkingExpanded }: MessageListProps) {
  return (
    <Box flexDirection="column">
      {messages.map((msg) => {
        if (msg.role === "user") {
          return <UserMessage key={msg.id} text={msg.text} />;
        }
        if (msg.role === "system") {
          return (
            <SystemMessage
              key={msg.id}
              text={msg.text}
              sections={msg.sections}
              expanded={toolDetailExpanded}
            />
          );
        }
        return <AssistantMessage key={msg.id} message={msg} toolDetailExpanded={toolDetailExpanded} thinkingExpanded={thinkingExpanded} />;
      })}
      {currentStreaming && <AssistantMessage message={currentStreaming} toolDetailExpanded={toolDetailExpanded} thinkingExpanded={thinkingExpanded} />}
    </Box>
  );
}
