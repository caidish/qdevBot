/**
 * Status bar showing model, thinking level, and session phase.
 */

import React, { useState, useEffect } from "react";
import { Text, Box } from "ink";
import { Spinner } from "@inkjs/ui";
import { theme } from "../theme.js";
import type { SessionPhase } from "../types.js";

interface StatusBarProps {
  modelName: string;
  thinkingLevel: string;
  phase: SessionPhase;
  mcpStatus?: "connected" | "disconnected";
  backgroundTaskCount?: number;
}

const DOT_FRAMES = [".", "..", "..."];

export function StatusBar({ modelName, thinkingLevel, phase, mcpStatus, backgroundTaskCount }: StatusBarProps) {
  const [dotIndex, setDotIndex] = useState(0);

  const isActive = phase === "streaming" || phase === "tool_executing";

  useEffect(() => {
    if (!isActive) {
      setDotIndex(0);
      return;
    }
    const timer = setInterval(() => {
      setDotIndex((i) => (i + 1) % DOT_FRAMES.length);
    }, 500);
    return () => clearInterval(timer);
  }, [isActive]);

  function renderPhase() {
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
        {modelName && (
          <Text>{theme.separator(" | ")}{theme.textDim(modelName)}</Text>
        )}
        {thinkingLevel && thinkingLevel !== "off" && (
          <Text>{theme.separator(" | ")}{theme.statusThinking(`thinking: ${thinkingLevel}`)}</Text>
        )}
        <Text>{theme.separator(" | ")}</Text>
        {renderPhase()}
        {backgroundTaskCount != null && backgroundTaskCount > 0 && (
          <Text>{theme.separator(" | ")}<Text color="cyan">{backgroundTaskCount} bg</Text></Text>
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
