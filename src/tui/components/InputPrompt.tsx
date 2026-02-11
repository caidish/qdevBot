/**
 * Text input prompt at the bottom of the TUI.
 * Uses @inkjs/ui TextInput (uncontrolled). Handles /quit and /exit.
 */

import React, { useState, useCallback } from "react";
import { Text, Box } from "ink";
import { TextInput } from "@inkjs/ui";
import { theme } from "../theme.js";

interface InputPromptProps {
  onSubmit: (text: string) => void;
  disabled?: boolean;
}

export function InputPrompt({ onSubmit, disabled }: InputPromptProps) {
  // Use a key counter to reset the uncontrolled TextInput after submission
  const [inputKey, setInputKey] = useState(0);

  const handleSubmit = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      onSubmit(trimmed);
      setInputKey((k) => k + 1);
    },
    [onSubmit]
  );

  if (disabled) {
    return null;
  }

  return (
    <Box marginTop={1}>
      <Text>{theme.prompt("qdevbot> ")}</Text>
      <TextInput
        key={inputKey}
        onSubmit={handleSubmit}
      />
    </Box>
  );
}
