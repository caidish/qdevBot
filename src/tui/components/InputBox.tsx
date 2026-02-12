/**
 * Bordered text input with cursor, arrow key navigation, and command history.
 * Replaces @inkjs/ui TextInput to support up/down arrows and visible cursor.
 */

import React, { useCallback, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import chalk from "chalk";
import { useInputBuffer } from "../hooks/useInputBuffer.js";
import { useCommandHistory } from "../hooks/useCommandHistory.js";
import { loadHistory } from "../history.js";
import { matchCommands, matchCommandsWithInfo } from "../commands.js";
import type { CommandMatch } from "../commands.js";
import { CompletionList } from "./CompletionList.js";

interface InputBoxProps {
  onSubmit: (text: string) => void;
  disabled?: boolean;
  workspaceMode?: boolean;
  exitHint?: boolean;
  onNavigateDown?: () => void;
}

export function InputBox({ onSubmit, disabled, workspaceMode, exitHint, onNavigateDown }: InputBoxProps) {
  const buffer = useInputBuffer();
  const [initialHistory] = useState(() => loadHistory());
  const history = useCommandHistory(initialHistory);
  const tabCycleRef = useRef<{ matches: string[]; index: number } | null>(null);
  const [completionMatches, setCompletionMatches] = useState<CommandMatch[]>([]);
  const [completionIndex, setCompletionIndex] = useState(0);

  useInput(
    (input, key) => {
      if (disabled) return;

      // Helper: refresh the completion dropdown for the current value
      const refreshDropdown = (val: string) => {
        if (val.startsWith("/") && val.length >= 1) {
          const info = matchCommandsWithInfo(val);
          setCompletionMatches(info);
          setCompletionIndex(0);
        } else {
          setCompletionMatches([]);
          setCompletionIndex(0);
        }
      };

      // Tab completion for slash commands
      if (key.tab) {
        if (buffer.value.startsWith("/")) {
          const current = tabCycleRef.current;
          if (current && current.matches.length > 0) {
            // Cycle through matches
            current.index = (current.index + 1) % current.matches.length;
            buffer.setValue(current.matches[current.index]);
            setCompletionIndex(current.index);
          } else {
            const matches = matchCommands(buffer.value);
            if (matches.length === 1) {
              buffer.setValue(matches[0]);
              tabCycleRef.current = null;
              setCompletionMatches([]);
            } else if (matches.length > 1) {
              tabCycleRef.current = { matches, index: 0 };
              buffer.setValue(matches[0]);
              // Sync dropdown with tab cycle
              const info = matchCommandsWithInfo(buffer.value);
              setCompletionMatches(info);
              setCompletionIndex(0);
            }
          }
        }
        return;
      }

      // Any non-Tab input resets the tab cycle
      tabCycleRef.current = null;

      // Dropdown is visible when there are 2+ matches
      const dropdownVisible = completionMatches.length > 1;

      // Enter — when dropdown is visible, select the highlighted match; otherwise submit
      if (key.return) {
        if (dropdownVisible) {
          buffer.setValue(completionMatches[completionIndex].name);
          setCompletionMatches([]);
          setCompletionIndex(0);
          return;
        }
        setCompletionMatches([]);
        setCompletionIndex(0);
        const trimmed = buffer.value.trim();
        if (!trimmed) return;
        history.push(trimmed);
        onSubmit(trimmed);
        buffer.clear();
        return;
      }

      // Escape — dismiss dropdown
      if (key.escape) {
        setCompletionMatches([]);
        setCompletionIndex(0);
        return;
      }

      // Up/Down — navigate dropdown when visible, otherwise history
      if (key.upArrow) {
        if (dropdownVisible) {
          setCompletionIndex((completionIndex - 1 + completionMatches.length) % completionMatches.length);
          return;
        }
        const prev = history.navigateUp(buffer.value);
        if (prev !== null) buffer.setValue(prev);
        return;
      }
      if (key.downArrow) {
        if (dropdownVisible) {
          setCompletionIndex((completionIndex + 1) % completionMatches.length);
          return;
        }
        const next = history.navigateDown();
        if (next !== null) {
          buffer.setValue(next);
        } else if (buffer.value === "" && onNavigateDown) {
          onNavigateDown();
        }
        return;
      }

      // Backspace — update dropdown after delete
      if (key.backspace || key.delete) {
        buffer.deleteBack();
        // After deleteBack, value is updated via reducer; compute new value manually
        const newVal = buffer.value.length > 0
          ? buffer.value.slice(0, buffer.cursorOffset - 1) + buffer.value.slice(buffer.cursorOffset)
          : "";
        refreshDropdown(newVal);
        return;
      }

      // Arrow keys (left/right)
      if (key.leftArrow) {
        buffer.moveCursorLeft();
        return;
      }
      if (key.rightArrow) {
        buffer.moveCursorRight();
        return;
      }

      // Home / End
      if (key.ctrl && input === "a") {
        buffer.moveHome();
        return;
      }
      if (key.ctrl && input === "e") {
        buffer.moveEnd();
        return;
      }

      // Ctrl+D = delete forward
      if (key.ctrl && input === "d") {
        buffer.deleteForward();
        return;
      }

      // Regular character input
      if (input && !key.ctrl && !key.meta) {
        buffer.insert(input);
        // Compute what the value will be after insert
        const newVal =
          buffer.value.slice(0, buffer.cursorOffset) +
          input +
          buffer.value.slice(buffer.cursorOffset);
        refreshDropdown(newVal);
      }
    },
    { isActive: !disabled && !workspaceMode }
  );

  // Compute completion hint for single-match prefix
  const getCompletionHint = (): string => {
    const { value } = buffer;
    if (!value.startsWith("/") || tabCycleRef.current) return "";
    const matches = matchCommands(value);
    if (matches.length === 1 && matches[0] !== value) {
      return matches[0].slice(value.length);
    }
    return "";
  };

  // Render the buffer with a visible cursor
  const renderWithCursor = () => {
    const { value, cursorOffset } = buffer;

    if (value.length === 0) {
      const placeholder = exitHint
        ? "Type /exit to force quit, or wait for agent..."
        : "Type your message...";
      return (
        <Text>
          {chalk.inverse(" ")}
          <Text dimColor>{placeholder}</Text>
        </Text>
      );
    }

    const before = value.slice(0, cursorOffset);
    const cursorChar =
      cursorOffset < value.length
        ? chalk.inverse(value[cursorOffset])
        : chalk.inverse(" ");
    const after = value.slice(cursorOffset + 1);
    const hint = getCompletionHint();

    return (
      <Text>
        {before + cursorChar + after}
        {hint && <Text dimColor>{hint}</Text>}
      </Text>
    );
  };

  const prefix = disabled
    ? chalk.gray("> ")
    : chalk.cyan.bold("> ");

  return (
    <>
      <Box marginTop={0}>
        <Text>{prefix}</Text>
        {disabled
          ? <Text dimColor>...</Text>
          : renderWithCursor()}
      </Box>
      {completionMatches.length > 1 && (
        <CompletionList matches={completionMatches} selectedIndex={completionIndex} />
      )}
    </>
  );
}
