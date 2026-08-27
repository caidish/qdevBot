/**
 * Slash command registry for qdevBot TUI.
 * Provides command definitions and prefix-matching for tab completion.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { getWorkspaceDir } from "../config.js";
import { loadWorkspaceContext, loadSkills, loadMemory, loadCategorizedMemory } from "../context.js";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { ContextSection } from "./types.js";
import type { WorkspaceIndexer } from "../retrieval/index.js";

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
  { name: "/compact", aliases: [], description: "Compact conversation context" },
  { name: "/mcp", aliases: [], description: "instrMCP status and tools" },
  { name: "/model", aliases: [], description: "Show or change model and thinking level" },
  { name: "/instrmcp-config", aliases: ["/params"], description: "Configure instrMCP parameter visibility" },
  { name: "/index", aliases: [], description: "Manage workspace search index (status, rebuild)" },
  { name: "/search", aliases: [], description: "Search workspace knowledge files" },
  { name: "/loop", aliases: [], description: "Autonomous loop: /loop [N] <prompt> (Esc stops)" },
  { name: "/goal", aliases: [], description: "Goal mode: /goal <objective> | status | pause | resume | cancel | skip | budget <free text> | queue …" },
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

/** Match one exact slash command and its space-delimited arguments, never lookalike prefixes. */
export function isSlashCommandWithArgs(text: string, command: string): boolean {
  return text === command || text.startsWith(`${command} `);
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
  lines.push("");
  lines.push("Keybindings:");
  lines.push("  ctrl+b  - Move current tool to background");
  lines.push("  ctrl+g  - Toggle background task panel");
  lines.push("  ctrl+w  - Toggle workspace panel");
  lines.push("  ctrl+p  - Toggle instrMCP panel");
  lines.push("  ctrl+t  - Toggle detail view (tool args + thinking)");
  lines.push("  esc     - Abort running agent / close panel");
  lines.push("  ↓       - Navigate to status bar panels");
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
  contextUsage?: { tokens: number; contextWindow: number; percent: number } | null;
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

  // Context usage
  if (info.contextUsage) {
    const u = info.contextUsage;
    const tokensK = (u.tokens / 1000).toFixed(1);
    const windowK = (u.contextWindow / 1000).toFixed(0);
    lines.push(`**Context:** ${tokensK}k / ${windowK}k tokens (${Math.round(u.percent)}%)`);
  }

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

/**
 * Build structured context sections for the interactive /context display.
 * Uses categorized memory instead of legacy MEMORY.md.
 */
export function buildContextSections(info: ContextInfo): ContextSection[] {
  const workspaceDir = getWorkspaceDir();
  const sections: ContextSection[] = [];

  // Config
  const configDetails = [
    `Model: ${info.modelName}`,
    `Thinking: ${info.thinkingLevel}`,
    `Workspace: ${workspaceDir}`,
  ];
  let configSummary = `${info.modelName} | ${info.thinkingLevel}`;
  if (info.contextUsage) {
    const u = info.contextUsage;
    const tokensK = (u.tokens / 1000).toFixed(1);
    const windowK = (u.contextWindow / 1000).toFixed(0);
    const usageLine = `Context: ${tokensK}k / ${windowK}k tokens (${Math.round(u.percent)}%)`;
    configDetails.push(usageLine);
    configSummary += ` | ${Math.round(u.percent)}% ctx`;
  }
  sections.push({
    title: "Config",
    summary: configSummary,
    details: configDetails,
  });

  // Workspace files
  const contextFiles = loadWorkspaceContext(workspaceDir);
  const totalChars = contextFiles.reduce((sum, f) => sum + f.content.length, 0);
  sections.push({
    title: "Workspace files",
    summary: `${contextFiles.length} files (${totalChars} chars)`,
    details: contextFiles.length > 0
      ? contextFiles.map((f) => `${f.name} (${f.content.length} chars)`)
      : ["(none)"],
  });

  // On-demand files
  const onDemandNames = ["WORKFLOW.md", "TOOLS.md", "INSTRUMENTS.md", "SAFETY.md"];
  const onDemandPresent = onDemandNames.filter((n) => existsSync(join(workspaceDir, n)));
  if (onDemandPresent.length > 0) {
    sections.push({
      title: "On-demand files",
      summary: `${onDemandPresent.length} available`,
      details: onDemandPresent,
    });
  }

  // Skills
  const skills = loadSkills(workspaceDir);
  if (skills.length > 0) {
    sections.push({
      title: "Skills",
      summary: `${skills.length} skills`,
      details: skills.map((s) => `${s.name} (${s.content.length} chars)`),
    });
  }

  // Memory (categorized)
  const memory = loadCategorizedMemory(workspaceDir);
  const memDetails: string[] = [];
  let catCount = 0;
  if (memory.preferences) {
    const lines = memory.preferences.split("\n").length;
    memDetails.push(`preferences (${lines} lines)`);
    catCount++;
  }
  if (memory.knowledge) {
    memDetails.push("knowledge (last 20 lines)");
    catCount++;
  }
  if (memory.procedures) {
    memDetails.push("procedures (last 20 lines)");
    catCount++;
  }
  if (memory.todayLog) {
    memDetails.push("today log");
    catCount++;
  }
  if (memory.yesterdayLog) {
    memDetails.push("yesterday log");
    catCount++;
  }
  sections.push({
    title: "Memory",
    summary: catCount > 0 ? `${catCount} categories` : "empty",
    details: memDetails.length > 0 ? memDetails : ["(no memory files)"],
  });

  // Active tools
  sections.push({
    title: "Active tools",
    summary: `${info.activeToolNames.length} tools`,
    details: info.activeToolNames.length > 0 ? info.activeToolNames : ["(none)"],
  });

  // MCP tools
  if (info.mcpToolNames.length > 0) {
    sections.push({
      title: "MCP tools",
      summary: `Connected (${info.mcpToolNames.length})`,
      details: info.mcpToolNames,
    });
  } else {
    sections.push({
      title: "MCP tools",
      summary: "Not connected",
      details: ["(not connected)"],
    });
  }

  return sections;
}

/**
 * Info needed to display model details via /model command.
 */
export interface ModelInfo {
  currentModel: {
    id: string;
    name: string;
    provider: string;
    contextWindow: number;
    reasoning: boolean;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  thinkingLevel: string;
  availableModels: Array<{ id: string; name: string; provider: string }>;
}

/**
 * Format model info text for the /model command.
 */
export function formatModelText(info: ModelInfo): string {
  const m = info.currentModel;
  const ctxK = Math.round(m.contextWindow / 1000);
  const lines: string[] = [
    "## Current Model",
    "",
    `**Model:** ${m.provider}/${m.id}`,
    `**Name:** ${m.name}`,
    `**Thinking:** ${info.thinkingLevel}`,
    `**Context window:** ${ctxK}k tokens`,
    `**Reasoning:** ${m.reasoning ? "yes" : "no"}`,
    `**Cost:** $${m.cost.input}/M input, $${m.cost.output}/M output`,
  ];

  if (info.availableModels.length > 0) {
    lines.push("", "### Available models");
    for (const am of info.availableModels) {
      const marker = am.id === m.id && am.provider === m.provider ? " *(current)*" : "";
      lines.push(`- ${am.provider}/${am.id}${marker}`);
    }
  }

  lines.push("", "### Usage");
  lines.push("- `/model <provider/modelId>` — switch model");
  lines.push("- `/model thinking <level>` — change thinking (off|minimal|low|medium|high|xhigh)");

  return lines.join("\n");
}

/**
 * Format instrMCP status/tool info for the /mcp command.
 * Subcommands: status (default), tools, search <q>, describe <tool>, resources, reconnect.
 */
export async function formatMCPText(
  adapter: InstrMCPAdapter | null,
  subcommand?: string,
): Promise<string> {
  if (!adapter) {
    return "instrMCP not configured. Set connection details in ~/.qdevbot/config/instrmcp.json.";
  }

  const sub = (subcommand || "status").trim();

  // /mcp reconnect
  if (sub === "reconnect") {
    try {
      await adapter.disconnect();
      await adapter.connect();
      const s = adapter.status();
      return `Reconnected to instrMCP.\nTools: ${s.toolCount} | URL: ${s.serverUrl || "N/A"}`;
    } catch (err: any) {
      return `Reconnect failed: ${err.message}`;
    }
  }

  // /mcp resources
  if (sub === "resources") {
    try {
      const resources = await adapter.listResources();
      if (resources.length === 0) {
        return "No MCP resources available.";
      }
      const lines = ["## MCP Resources", ""];
      for (const r of resources) {
        lines.push(`- **${r.name}** \`${r.uri}\``);
        if (r.description) lines.push(`  ${r.description}`);
      }
      return lines.join("\n");
    } catch (err: any) {
      return `Failed to list resources: ${err.message}`;
    }
  }

  // /mcp describe <tool>
  if (sub.startsWith("describe ")) {
    const toolName = sub.slice(9).trim();
    const desc = await adapter.describe(toolName);
    if (!desc) return `Tool '${toolName}' not found.`;
    const lines = [`## ${desc.name}`, ""];
    if (desc.description) lines.push(desc.description, "");
    lines.push("```json", JSON.stringify(desc.inputSchema, null, 2), "```");
    return lines.join("\n");
  }

  // /mcp search <query>
  if (sub.startsWith("search ")) {
    const query = sub.slice(7).trim();
    const results = adapter.search(query);
    if (results.length === 0) return `No tools matching '${query}'.`;
    const lines = [`## Search: ${query}`, ""];
    for (const r of results) {
      lines.push(`- **${r.name}** — ${r.description}`);
    }
    return lines.join("\n");
  }

  // /mcp tools
  if (sub === "tools") {
    const tools = adapter.search(""); // empty search returns all
    const annotations = adapter.getAnnotations();
    if (tools.length === 0) return "No tools available.";
    const lines = ["## instrMCP Tools", ""];
    for (const t of tools) {
      const ann = annotations.get(t.name);
      let markers = "";
      if (ann?.readOnlyHint) markers += " \u{1F512}";
      if (ann?.destructiveHint) markers += " \u26A0\uFE0F";
      lines.push(`- **${t.name}**${markers} — ${t.description}`);
    }
    return lines.join("\n");
  }

  // /mcp or /mcp status (default)
  const s = adapter.status();
  const statusDot = s.connected ? "\u{1F7E2}" : "\u{1F534}";
  const lines = [
    `## instrMCP ${statusDot}`,
    "",
    `**Status:** ${s.connected ? "Connected" : "Disconnected"}`,
    `**URL:** ${s.serverUrl || "N/A"}`,
    `**Tools:** ${s.toolCount}`,
    `**Cache:** ${s.cacheAvailable ? "Available" : "None"}`,
  ];
  if (Object.keys(s.categories).length > 0) {
    lines.push("", "### Categories");
    for (const [cat, count] of Object.entries(s.categories)) {
      lines.push(`- ${cat}: ${count}`);
    }
  }
  return lines.join("\n");
}

/**
 * Format the /index slash command output (status / rebuild / unknown subcommand).
 */
export function formatIndexText(
  indexer: WorkspaceIndexer,
  subcommand?: string,
): string {
  const sub = (subcommand || "").trim();

  if (sub === "rebuild") {
    const t0 = Date.now();
    const r = indexer.reindex();
    return `Rebuilt index: ${r.filesIndexed} files, ${r.sectionsIndexed} sections in ${Date.now() - t0}ms.`;
  }

  // status (also handles unknown subcommand and empty)
  const s = indexer.status();
  const header = sub && sub !== "status"
    ? [`Unknown subcommand '${sub}'; showing status.`, ""]
    : [];
  const lines = [
    ...header,
    "## Workspace Index",
    "",
    `**Path:** ${getWorkspaceDir()}/index.sqlite`,
    `**Files:** ${s.filesIndexed}`,
    `**Sections:** ${s.sectionsIndexed}`,
    `**Last reindex:** ${s.lastReindexAt ? new Date(s.lastReindexAt).toISOString() : "never"}`,
    "",
    "### Subcommands",
    "- `/index` — show this status",
    "- `/index rebuild` — full rebuild from scratch",
  ];
  return lines.join("\n");
}

/**
 * Format the /search slash command output (inline retrieval, no LLM turn).
 */
export function formatSearchText(
  indexer: WorkspaceIndexer,
  query: string,
): string {
  const trimmed = query.trim();
  if (!trimmed) {
    return "Usage: `/search <query>` — searches ~/.qdevbot/workspace/ knowledge files.";
  }
  const results = indexer.search(trimmed, 10);
  if (results.length === 0) {
    return `No matches for: ${trimmed}`;
  }
  const lines = [`## Search: ${trimmed}`, ""];
  for (const r of results) {
    lines.push(`### ${r.headingPath} _(line ${r.startLine})_`);
    lines.push(r.snippet.replace(/<mark>/g, "**").replace(/<\/mark>/g, "**"));
    if (r.matchedTerms.length > 0) {
      lines.push(`*matched: ${r.matchedTerms.join(", ")}*`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
