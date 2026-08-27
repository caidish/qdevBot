/**
 * Prompt types for qdevBot system prompt building.
 */

import type { ToolAnnotations, MCPToolInfo, InstrumentInventoryEntry } from "../mcp/types.js";
import type { Profile } from "../config.js";

/** Prompt mode controls which sections are included in the system prompt. */
export enum PromptMode {
  /** Full mode: all sections including skills, memory, heartbeats. */
  Full = "full",
  /** Sub mode: same as Full minus skills, memory, heartbeats. */
  Sub = "sub",
}

/** Context passed to section builders for assembling the system prompt. */
export interface PromptBuildContext {
  /** Prompt mode (Full or Sub). */
  mode: PromptMode;
  /** Path to workspace directory containing domain knowledge files. */
  workspaceDir: string;
  /** Names of active base tools (e.g., ["read", "bash", "edit", "write"]). */
  activeTools: string[];
  /** Names of MCP tools discovered from instrMCP server. */
  mcpToolNames: string[];
  /** Full MCP tool metadata discovered from instrMCP server. */
  mcpToolSchemas?: MCPToolInfo[];
  /** Compact station inventory discovered from instrMCP. */
  mcpInstrumentInventory?: InstrumentInventoryEntry[];
  /** Tool annotations from instrMCP (tool name → annotations). */
  mcpAnnotations?: Map<string, ToolAnnotations>;
  /** Set of disabled tool names to exclude from prompt. */
  disabledTools?: Set<string>;
  /** Whether the delegate tool is available (subagents enabled). */
  hasDelegate?: boolean;
  /** Agent profile (default: measurement). Coding profile inserts the coding section. */
  profile?: Profile;
  /** Desktop control kernels expose the live Measurement Dashboard publisher. */
  desktopObservability?: boolean;
}
