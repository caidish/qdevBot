/**
 * Workspace exploration bar.
 * Collapsed: shows a hint line. Expanded: shows navigable file list.
 * Ctrl+W toggles, Up/Down navigate, Enter opens, Escape exits.
 */

import React, { useState, useEffect } from "react";
import { Box, Text, useInput } from "ink";
import chalk from "chalk";
import { listWorkspaceFiles, openFile } from "../workspace.js";
import type { WorkspaceFile } from "../workspace.js";
import { checkWorkspaceIntegrity } from "../../context.js";
import { getWorkspaceDir } from "../../config.js";

interface WorkspaceBarProps {
  active: boolean;
  onExit: () => void;
  focused?: boolean;
}

export function WorkspaceBar({ active, onExit, focused }: WorkspaceBarProps) {
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Refresh file list when entering workspace mode
  useEffect(() => {
    if (active) {
      setFiles(listWorkspaceFiles());
      setSelectedIndex(0);
    }
  }, [active]);

  useInput(
    (input, key) => {
      if (key.escape || (key.ctrl && input === "w")) {
        onExit();
        return;
      }

      if (key.upArrow) {
        setSelectedIndex((prev) => (prev - 1 + files.length) % files.length);
        return;
      }
      if (key.downArrow) {
        setSelectedIndex((prev) => (prev + 1) % files.length);
        return;
      }

      if (key.return && files.length > 0) {
        openFile(files[selectedIndex].path);
        return;
      }
    },
    { isActive: active }
  );

  // Collapsed state — gutter dot with integrity indicator
  if (!active) {
    const integrity = checkWorkspaceIntegrity(getWorkspaceDir());
    const dot = integrity.healthy ? chalk.green("\u25CF") : chalk.yellow("\u25CF");
    return (
      <Box>
        <Box width={2} flexShrink={0}>
          <Text>{focused ? chalk.cyan.bold("> ") : dot}</Text>
        </Box>
        <Box flexGrow={1}>
          <Text dimColor={!focused} bold={focused}>Workspace  {chalk.dim("ctrl+w")}</Text>
        </Box>
      </Box>
    );
  }

  // Expanded state — bordered file list
  return (
    <Box
      borderStyle="single"
      borderColor="yellow"
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <Text>{chalk.yellow.bold("Workspace")} <Text dimColor>{"  \u2191\u2193 navigate  \u23ce open  esc close"}</Text></Text>
      {files.map((file, i) => {
        const isSelected = i === selectedIndex;
        return (
          <Box key={file.path}>
            <Text>
              {isSelected ? chalk.yellow.bold("> ") : "  "}
              {isSelected
                ? chalk.yellow.bold(file.name.padEnd(30))
                : chalk.yellow(file.name.padEnd(30))}
              <Text dimColor>{file.description}</Text>
            </Text>
          </Box>
        );
      })}
      {files.length === 0 && (
        <Text dimColor>No workspace files found.</Text>
      )}
    </Box>
  );
}
