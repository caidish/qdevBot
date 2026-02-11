/**
 * Slash command registry for qdevBot TUI.
 * Provides command definitions and prefix-matching for tab completion.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { getWorkspaceDir } from "../config.js";
import { loadWorkspaceContext, loadSkills, loadMemory } from "../context.js";

export interface SlashCommand {
  name: string;
  aliases: string[];
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "/exit", aliases: [], description: "Exit qdevBot" },
  { name: "/help", aliases: [], description: "Show available commands" },
  { name: "/clear", aliases: [], description: "Clear conversation" },
  { name: "/memory", aliases: [], description: "Show workspace memory" },
  { name: "/context", aliases: [], description: "Show agent context" },
];

export interface CommandMatch {
  name: string;
  description: string;
}

/**
 * Return command names with descriptions matching a given prefix.
 * Case-insensitive prefix match.
 */
export function matchCommandsWithInfo(prefix: string): CommandMatch[] {
  const lower = prefix.toLowerCase();
  const matches: CommandMatch[] = [];
  for (const cmd of SLASH_COMMANDS) {
    if (cmd.name.toLowerCase().startsWith(lower)) {
      matches.push({ name: cmd.name, description: cmd.description });
    }
    for (const alias of cmd.aliases) {
      if (alias.toLowerCase().startsWith(lower)) {
        matches.push({ name: alias, description: cmd.description });
      }
    }
  }
  return matches;
}

/**
 * Return all command names (including aliases) matching a given prefix.
 * Case-insensitive prefix match.
 */
export function matchCommands(prefix: string): string[] {
  const lower = prefix.toLowerCase();
  const matches: string[] = [];
  for (const cmd of SLASH_COMMANDS) {
    if (cmd.name.toLowerCase().startsWith(lower)) {
      matches.push(cmd.name);
    }
    for (const alias of cmd.aliases) {
      if (alias.toLowerCase().startsWith(lower)) {
        matches.push(alias);
      }
    }
  }
  return matches;
}

/**
 * Check if a string is an exit command.
 * Accepts /exit (primary) and /quit (legacy, for plain-mode CLI).
 */
export function isQuitCommand(text: string): boolean {
  return text === "/exit" || text === "/quit";
}

/**
 * Check if a string matches any known command (name or alias).
 */
export function isKnownCommand(text: string): boolean {
  const lower = text.toLowerCase();
  return SLASH_COMMANDS.some(
    (cmd) =>
      cmd.name.toLowerCase() === lower ||
      cmd.aliases.some((a) => a.toLowerCase() === lower)
  );
}

/**
 * Format help text listing all commands.
 */
export function formatHelpText(): string {
  const lines: string[] = ["Available commands:"];
  for (const cmd of SLASH_COMMANDS) {
    const aliases = cmd.aliases.length > 0 ? ` (${cmd.aliases.join(", ")})` : "";
    lines.push(`  ${cmd.name}${aliases} - ${cmd.description}`);
  }
  return lines.join("\n");
}

/**
 * Read and format workspace MEMORY.md for display.
 * Returns the file content or a message if no memory file exists.
 */
export function formatMemoryText(): string {
  const memoryPath = join(getWorkspaceDir(), "MEMORY.md");
  if (!existsSync(memoryPath)) {
    return "No memory file found at " + memoryPath;
  }
  const content = readFileSync(memoryPath, "utf-8").trim();
  if (!content) {
    return "Memory file is empty.";
  }
  return content;
}

/**
 * Info needed from the runtime session to build the context summary.
 */
export interface ContextInfo {
  modelName: string;
  thinkingLevel: string;
  mcpToolNames: string[];
  activeToolNames: string[];
}

/**
 * Build a summary of what's currently loaded in the agent's context.
 */
export function formatContextText(info: ContextInfo): string {
  const workspaceDir = getWorkspaceDir();
  const lines: string[] = ["## Agent Context"];

  // Model & thinking
  lines.push("");
  lines.push(`**Model:** ${info.modelName}`);
  lines.push(`**Thinking:** ${info.thinkingLevel}`);
  lines.push(`**Workspace:** ${workspaceDir}`);

  // Workspace files loaded into system prompt
  const contextFiles = loadWorkspaceContext(workspaceDir);
  lines.push("");
  lines.push("### Workspace files (in system prompt)");
  if (contextFiles.length > 0) {
    for (const f of contextFiles) {
      const charCount = f.content.length;
      lines.push(`- ${f.name} (${charCount} chars)`);
    }
  } else {
    lines.push("- (none)");
  }

  // On-demand files (available but not loaded)
  const onDemandNames = ["WORKFLOW.md", "TOOLS.md", "INSTRUMENTS.md", "SAFETY.md"];
  const onDemandPresent = onDemandNames.filter((n) =>
    existsSync(join(workspaceDir, n))
  );
  if (onDemandPresent.length > 0) {
    lines.push("");
    lines.push("### On-demand files (not loaded, read when needed)");
    for (const n of onDemandPresent) {
      lines.push(`- ${n}`);
    }
  }

  // Skills
  const skills = loadSkills(workspaceDir);
  if (skills.length > 0) {
    lines.push("");
    lines.push("### Skills");
    for (const s of skills) {
      lines.push(`- ${s.name} (${s.content.length} chars)`);
    }
  }

  // Memory
  const memory = loadMemory(workspaceDir);
  lines.push("");
  lines.push("### Memory");
  if (memory) {
    const memLines = memory.split("\n").length;
    lines.push(`- MEMORY.md loaded (${memLines} lines, ${memory.length} chars)`);
  } else {
    lines.push("- No MEMORY.md");
  }

  // Active tools
  lines.push("");
  lines.push("### Active tools");
  if (info.activeToolNames.length > 0) {
    for (const t of info.activeToolNames) {
      lines.push(`- ${t}`);
    }
  } else {
    lines.push("- (none)");
  }

  // MCP tools
  lines.push("");
  lines.push("### MCP tools (instrMCP)");
  if (info.mcpToolNames.length > 0) {
    for (const t of info.mcpToolNames) {
      lines.push(`- ${t}`);
    }
  } else {
    lines.push("- (not connected)");
  }

  return lines.join("\n");
}
