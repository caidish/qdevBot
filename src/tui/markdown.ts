/**
 * Markdown rendering for TUI output.
 * Uses Pi-Agent's Markdown class (marked.lexer + custom token renderer)
 * instead of marked-terminal, which has compatibility issues with marked v15.
 */

import { Markdown, type MarkdownTheme } from "@mariozechner/pi-tui";
import chalk from "chalk";

const mdTheme: MarkdownTheme = {
  heading: chalk.green.bold,
  link: chalk.blue,
  linkUrl: chalk.blue.underline,
  code: chalk.yellow,
  codeBlock: chalk.yellow,
  codeBlockBorder: chalk.dim,
  quote: chalk.gray.italic,
  quoteBorder: chalk.gray,
  hr: chalk.dim,
  listBullet: chalk.cyan,
  bold: chalk.bold,
  italic: chalk.italic,
  strikethrough: chalk.strikethrough,
  underline: chalk.underline,
};

/**
 * Render a markdown string to ANSI-formatted terminal text.
 */
export function renderMarkdown(raw: string, width?: number): string {
  if (!raw.trim()) return "";
  try {
    const cols = width ?? process.stdout.columns ?? 80;
    const md = new Markdown(raw, 0, 0, mdTheme);
    const lines = md.render(cols);
    // Join and trim trailing blank lines
    return lines.join("\n").replace(/\n+$/, "");
  } catch {
    return raw;
  }
}
