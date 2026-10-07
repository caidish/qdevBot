/**
 * Tool assembly for qdevBot.
 * Creates base tool overrides and custom tools for AgentSession.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { BackgroundTaskManager } from "../background/manager.js";
import type { BackgroundSignal } from "../background/signal.js";
import { wrapToolForBackground, wrapToolDefinitionForBackground } from "../background/wrapper.js";
import { wrapToolForReflection, wrapToolDefinitionForReflection } from "../hooks/reflection.js";
import type { HooksConfig } from "../hooks/index.js";
import type { TraceEmitter } from "../telemetry/trace.js";
import { MemoryManager } from "../memory/index.js";
import { SnapshotMap } from "./internal/snapshots.js";
import { createReadTool } from "./read.js";
import { createBashTool } from "./bash.js";
import { createWriteTool } from "./write.js";
import { createPatchTool, createMultiPatchTool } from "./patch.js";
import { createFsSearchTool, createFindFilesTool } from "./search.js";
import {
  createInstrMCPProxyTool,
  createSafetyCheckTool,
  createMeasurementPlanTool,
} from "./instrmcp.js";
import {
  createMemorySaveTool,
  createMemorySearchTool,
} from "./memory.js";
import { createSemSearchTool } from "./sem-search.js";
import type { WorkspaceIndexer } from "../retrieval/index.js";
import { createCheckBackgroundTool } from "./check-background.js";
import { createDelegateTool } from "./delegate.js";
import { createStationOnboardingTool } from "./station-onboarding.js";
import type { DelegateOrchestrator } from "../subagent/orchestrator.js";
import type { RoleConfig } from "../subagent/types.js";
import type { ToolsConfig } from "../config.js";

export interface BackgroundWrapConfig {
  manager: BackgroundTaskManager;
  signal: BackgroundSignal;
  instrMcpTimeoutMs: number;
  bashTimeoutMs: number;
  delegateTimeoutMs: number;
  enabled: boolean;
}

export interface PlanningTools {
  todo_write: ToolDefinition;
  todo_read: ToolDefinition;
}

/**
 * Create the base tools override map for AgentSessionConfig.baseToolsOverride.
 * These replace Pi-Agent's default tools entirely.
 * `edit` is omitted: patch (custom tool) is the editing primitive in Phase 1+.
 */
export function createBaseToolsOverride(
  cwd: string,
  toolsConfig: ToolsConfig,
  hooksConfig: HooksConfig,
  bgConfig?: BackgroundWrapConfig,
  trace?: TraceEmitter,
): Record<string, AgentTool> {
  let bash: AgentTool = createBashTool(cwd, toolsConfig.bash.shellPath);
  if (bgConfig?.enabled && bgConfig.bashTimeoutMs > 0) {
    bash = wrapToolForBackground(bash, {
      autoBackgroundMs: bgConfig.bashTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    });
  }
  bash = wrapToolForReflection(bash, hooksConfig.reflection, trace);

  const read = wrapToolForReflection(createReadTool(cwd, toolsConfig.read), hooksConfig.reflection, trace);
  const write = wrapToolForReflection(createWriteTool(cwd), hooksConfig.reflection, trace);

  return { read, bash, write };
}

/**
 * Create custom domain tools for AgentSessionConfig.customTools.
 * Includes file ergonomics (patch, multi_patch, fs_search, find_files),
 * domain tools (instrMCP, safety, measurement plan), memory, planning, delegate.
 */
export function createCustomTools(
  cwd: string,
  toolsConfig: ToolsConfig,
  hooksConfig: HooksConfig,
  snapshots: SnapshotMap,
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  indexer: WorkspaceIndexer | null,
  bgConfig?: BackgroundWrapConfig,
  orchestrator?: DelegateOrchestrator | null,
  roles?: Map<string, RoleConfig> | null,
  planningTools?: PlanningTools | null,
  trace?: TraceEmitter,
  includeInstrMcpTool = true,
): ToolDefinition[] {
  let instrmcp: ToolDefinition = createInstrMCPProxyTool(adapter);
  if (bgConfig?.enabled && bgConfig.instrMcpTimeoutMs > 0) {
    instrmcp = wrapToolDefinitionForBackground(instrmcp, {
      autoBackgroundMs: bgConfig.instrMcpTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    }) as ToolDefinition;
  }
  instrmcp = wrapToolDefinitionForReflection(instrmcp, hooksConfig.reflection, trace) as ToolDefinition;

  const wrap = (t: ToolDefinition): ToolDefinition =>
    wrapToolDefinitionForReflection(t, hooksConfig.reflection, trace) as ToolDefinition;

  const tools: ToolDefinition[] = [
    // File ergonomics (Phase 1)
    wrap(createPatchTool(cwd, snapshots, toolsConfig.patch.validation)),
    wrap(createMultiPatchTool(cwd, snapshots, toolsConfig.patch.validation)),
    wrap(createFsSearchTool(cwd, toolsConfig.search)),
    wrap(createFindFilesTool(cwd, toolsConfig.findFiles)),
    // Domain
    ...(includeInstrMcpTool ? [instrmcp] : []),
    createSafetyCheckTool(),       // intentionally NOT wrapped (in neverReflectTools default)
    wrap(createMeasurementPlanTool()),
    wrap(createMemorySaveTool(memoryManager)),
    wrap(createMemorySearchTool(memoryManager)),
    ...(indexer ? [wrap(createSemSearchTool(indexer))] : []),
  ];

  if (bgConfig) {
    tools.push(wrap(createCheckBackgroundTool(bgConfig.manager)));
  }

  if (planningTools) {
    tools.push(wrap(planningTools.todo_write));
    tools.push(wrap(planningTools.todo_read));
  }

  if (orchestrator && roles) {
    let delegate: ToolDefinition = createDelegateTool(orchestrator, roles);
    if (bgConfig?.enabled && bgConfig.delegateTimeoutMs > 0) {
      delegate = wrapToolDefinitionForBackground(delegate, {
        autoBackgroundMs: bgConfig.delegateTimeoutMs,
        manager: bgConfig.manager,
        signal: bgConfig.signal,
      }) as ToolDefinition;
    }
    tools.push(wrap(delegate));
  }

  return tools;
}

/** Minimal standalone qdevBot surface: instrMCP, Station onboarding, and safety. */
export function createStandaloneTools(adapter: InstrMCPAdapter | null): ToolDefinition[] {
  return [
    createInstrMCPProxyTool(adapter),
    createStationOnboardingTool(),
    createSafetyCheckTool(),
  ];
}

export { createReadTool } from "./read.js";
export { createBashTool } from "./bash.js";
export { createWriteTool } from "./write.js";
export { createPatchTool, createMultiPatchTool } from "./patch.js";
export { createFsSearchTool, createFindFilesTool } from "./search.js";
export { createStationOnboardingTool } from "./station-onboarding.js";
export {
  createInstrMCPProxyTool,
  createSafetyCheckTool,
  createMeasurementPlanTool,
} from "./instrmcp.js";
export {
  createMemorySaveTool,
  createMemorySearchTool,
} from "./memory.js";
export { createSemSearchTool } from "./sem-search.js";
export { createPlanTool } from "../planning/tool-plan.js";
export { createDelegateTool } from "./delegate.js";
export { SnapshotMap } from "./internal/snapshots.js";
