/**
 * Tool assembly for qdevBot.
 * Creates base tool overrides and custom tools for AgentSession.
 */

import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import { MemoryManager } from "../memory/index.js";
import { createReadTool } from "./read.js";
import { createBashTool } from "./bash.js";
import { createEditTool } from "./edit.js";
import { createWriteTool } from "./write.js";
import {
  createInstrMCPProxyTool,
  createSafetyCheckTool,
  createMeasurementPlanTool,
} from "./instrmcp.js";
import {
  createMemorySaveTool,
  createMemorySearchTool,
} from "./memory.js";

/**
 * Create the base tools override map for AgentSessionConfig.baseToolsOverride.
 * These replace Pi-Agent's default tools entirely.
 */
export function createBaseToolsOverride(cwd: string): Record<string, AgentTool> {
  return {
    read: createReadTool(cwd),
    bash: createBashTool(cwd),
    edit: createEditTool(cwd),
    write: createWriteTool(cwd),
  };
}

/**
 * Create custom domain tools for AgentSessionConfig.customTools.
 * Includes instrMCP proxy, safety check, measurement plan, and memory tools.
 *
 * Accepts an explicit MemoryManager so it can be shared with auto-recall.
 */
export function createCustomTools(
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
): ToolDefinition[] {
  return [
    createInstrMCPProxyTool(adapter),
    createSafetyCheckTool(),
    createMeasurementPlanTool(),
    createMemorySaveTool(memoryManager),
    createMemorySearchTool(memoryManager),
  ];
}

export { createReadTool } from "./read.js";
export { createBashTool } from "./bash.js";
export { createEditTool } from "./edit.js";
export { createWriteTool } from "./write.js";
export {
  createInstrMCPProxyTool,
  createSafetyCheckTool,
  createMeasurementPlanTool,
} from "./instrmcp.js";
export {
  createMemorySaveTool,
  createMemorySearchTool,
} from "./memory.js";
