/**
 * Tool assembly for qdevBot.
 * Creates base tool overrides and custom tools for AgentSession.
 */

import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { BackgroundTaskManager } from "../background/manager.js";
import type { BackgroundSignal } from "../background/signal.js";
import { wrapToolForBackground, wrapToolDefinitionForBackground } from "../background/wrapper.js";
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
import { createCheckBackgroundTool } from "./check-background.js";
import { createEnterPlanModeTool, createExitPlanModeTool } from "./plan.js";
import { createDelegateTool } from "./delegate.js";
import type { PlanManager } from "../planning/manager.js";
import type { TodoManager } from "../todos/manager.js";
import { createTodoWriteTool, createTodoReadTool } from "./todos.js";
import type { SubagentRunner } from "../subagent/runner.js";
import { wrapWriteForPlanMode, wrapEditForPlanMode, wrapBashForPlanMode } from "../planning/sandbox.js";

export interface BackgroundWrapConfig {
  manager: BackgroundTaskManager;
  signal: BackgroundSignal;
  instrMcpTimeoutMs: number;
  bashTimeoutMs: number;
  enabled: boolean;
}

/**
 * Create the base tools override map for AgentSessionConfig.baseToolsOverride.
 * These replace Pi-Agent's default tools entirely.
 * When background config is provided, wraps bash for background execution.
 * When planManager is provided, wraps write/edit/bash with plan mode sandbox.
 */
export function createBaseToolsOverride(
  cwd: string,
  bgConfig?: BackgroundWrapConfig,
  planManager?: PlanManager | null,
): Record<string, AgentTool> {
  let bash: AgentTool = createBashTool(cwd);
  if (bgConfig?.enabled && bgConfig.bashTimeoutMs > 0) {
    bash = wrapToolForBackground(bash, {
      autoBackgroundMs: bgConfig.bashTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    });
  }

  let edit: AgentTool = createEditTool(cwd);
  let write: AgentTool = createWriteTool(cwd);

  // Plan mode sandbox: wrap write/edit/bash to enforce plan-file-only writes
  if (planManager) {
    write = wrapWriteForPlanMode(write, planManager, cwd);
    edit = wrapEditForPlanMode(edit, planManager, cwd);
    bash = wrapBashForPlanMode(bash, planManager);
  }

  return {
    read: createReadTool(cwd),
    bash,
    edit,
    write,
  };
}

/**
 * Create custom domain tools for AgentSessionConfig.customTools.
 * Includes instrMCP proxy, safety check, measurement plan, memory, and check_background tools.
 * When background config is provided, wraps instrmcp for background execution.
 */
export function createCustomTools(
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  bgConfig?: BackgroundWrapConfig,
  planManager?: PlanManager | null,
  subagentRunner?: SubagentRunner | null,
  todoManager?: TodoManager | null,
): ToolDefinition[] {
  let instrmcp: ToolDefinition = createInstrMCPProxyTool(adapter, planManager);
  if (bgConfig?.enabled && bgConfig.instrMcpTimeoutMs > 0) {
    instrmcp = wrapToolDefinitionForBackground(instrmcp, {
      autoBackgroundMs: bgConfig.instrMcpTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    }) as ToolDefinition;
  }

  const tools: ToolDefinition[] = [
    instrmcp,
    createSafetyCheckTool(),
    createMeasurementPlanTool(),
    createMemorySaveTool(memoryManager),
    createMemorySearchTool(memoryManager),
  ];

  if (bgConfig) {
    tools.push(createCheckBackgroundTool(bgConfig.manager));
  }

  if (planManager) {
    tools.push(createEnterPlanModeTool(planManager));
    tools.push(createExitPlanModeTool(planManager));
  }

  if (todoManager) {
    tools.push(createTodoWriteTool(todoManager));
    tools.push(createTodoReadTool(todoManager));
  }

  // Delegate tool — NOT bg-wrapped: subagents have their own budget enforcement
  // (maxTurns/maxTokens) and auto-backgrounding loses results in single-message mode.
  if (subagentRunner) {
    tools.push(createDelegateTool(subagentRunner));
  }

  return tools;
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
export {
  createEnterPlanModeTool,
  createExitPlanModeTool,
} from "./plan.js";
export { createDelegateTool } from "./delegate.js";
