/**
 * Status bar showing model, thinking level, and session phase.
 */

import React from "react";
import { Text, Box } from "ink";
import { theme } from "../theme.js";
import type { SessionPhase } from "../types.js";

interface StatusBarProps {
  modelName: string;
  thinkingLevel: string;
  phase: SessionPhase;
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

export function StatusBar({ modelName, thinkingLevel, phase }: StatusBarProps) {
  return (
    <Box marginTop={0}>
      <Text>{theme.statusModel("qdevBot")}</Text>
      {modelName && (
        <Text>{theme.separator(" | ")}{theme.textDim(modelName)}</Text>
      )}
      {thinkingLevel && thinkingLevel !== "off" && (
        <Text>{theme.separator(" | ")}{theme.statusThinking(`thinking: ${thinkingLevel}`)}</Text>
      )}
      <Text>{theme.separator(" | ")}{theme.statusPhase(phaseLabel(phase))}</Text>
    </Box>
  );
}
