/**
 * Color theme for qdevBot TUI.
 * Mirrors Pi-Agent default theme colors via chalk.
 */

import chalk from "chalk";

export const theme = {
  // Primary colors
  primary: chalk.blue,
  primaryBold: chalk.blue.bold,

  // Text
  text: chalk.white,
  textDim: chalk.dim,
  textBold: chalk.bold,

  // User messages
  userPrefix: chalk.cyan.bold,
  userText: chalk.cyan,

  // Assistant
  assistantBorder: chalk.blue,
  assistantText: chalk.white,

  // Thinking
  thinking: chalk.dim.italic,
  thinkingBorder: chalk.gray,

  // Tools
  toolRunning: chalk.yellow,
  toolSuccess: chalk.green,
  toolError: chalk.red,
  toolName: chalk.yellow.bold,
  toolArgs: chalk.dim,
  toolDuration: chalk.dim,

  // Status
  statusModel: chalk.blue.bold,
  statusPhase: chalk.dim,
  statusReady: chalk.green,
  statusActive: chalk.yellow,
  statusThinking: chalk.magenta,

  // Errors
  error: chalk.red.bold,
  errorText: chalk.red,

  // Input
  prompt: chalk.green.bold,

  // Misc
  separator: chalk.dim,
  muted: chalk.gray,
} as const;
