/**
 * Tool factory for subagent roles.
 * Creates role-scoped base tools and custom tools based on RoleConfig.
 * Handles read-only MCP wrapper, memory_search-only, and submit_result injection.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { MCPServerConfig, ToolsConfig } from "../config.js";
import type { HooksConfig } from "../hooks/index.js";
import { wrapToolForReflection, wrapToolDefinitionForReflection } from "../hooks/reflection.js";
import type { TraceEmitter } from "../telemetry/trace.js";
import type { MemoryManager } from "../memory/index.js";
import type { WorkspaceIndexer } from "../retrieval/index.js";
import { createSemSearchTool } from "../tools/sem-search.js";
import type { RoleConfig } from "./types.js";
import type { SubmitResultPayload } from "../tools/submit-result.js";
import { createReadTool } from "../tools/read.js";
import { createBashTool } from "../tools/bash.js";
import { createWriteTool } from "../tools/write.js";
import { createPatchTool, createMultiPatchTool } from "../tools/patch.js";
import { createFsSearchTool, createFindFilesTool } from "../tools/search.js";
import { SnapshotMap } from "../tools/internal/snapshots.js";
import { createInstrMCPProxyTool, createSafetyCheckTool, isReadOnlyTool } from "../tools/instrmcp.js";
import { createMemorySearchTool } from "../tools/memory.js";
import { createSubmitResultTool } from "../tools/submit-result.js";
import { createPlanTool } from "../planning/tool-plan.js";
import { InstrMCPAdapter as InstrMCPAdapterClass } from "../mcp/instrmcp-adapter.js";

export interface SubagentToolSet {
  baseToolsOverride: Record<string, AgentTool>;
  customTools: ToolDefinition[];
  /** Own MCP adapter (Worker only) — caller must dispose after use. */
  ownAdapter: InstrMCPAdapter | null;
}

export interface ToolFactoryDeps {
  cwd: string;
  parentAdapter: InstrMCPAdapter | null;
  mcpConfig?: MCPServerConfig;
  memoryManager: MemoryManager;
  indexer: WorkspaceIndexer | null;
  resultCallback: (payload: SubmitResultPayload) => void;
  workspaceDir: string;
  /** Resolved tools config; provides defaults for read/patch/search. */
  toolsConfig: ToolsConfig;
  hooksConfig: HooksConfig;
  trace?: TraceEmitter;
}

/**
 * Create role-scoped tools for a subagent.
 * Returns base tools, custom tools, and an optional own MCP adapter to dispose.
 * Each subagent gets its own SnapshotMap (isolated from parent).
 */
export async function createSubagentTools(
  roleConfig: RoleConfig,
  deps: ToolFactoryDeps,
): Promise<SubagentToolSet> {
  const {
    cwd, parentAdapter, mcpConfig, memoryManager, indexer,
    resultCallback, workspaceDir, toolsConfig, hooksConfig, trace,
  } = deps;

  const wrap = (t: AgentTool): AgentTool => wrapToolForReflection(t, hooksConfig.reflection, trace);
  const wrapDef = (t: ToolDefinition): ToolDefinition =>
    wrapToolDefinitionForReflection(t, hooksConfig.reflection, trace) as ToolDefinition;

  // Per-subagent snapshot map (isolated from parent).
  const snapshots = new SnapshotMap();

  // --- Base tools (from roleConfig.baseTools) ---
  const baseToolsOverride: Record<string, AgentTool> = {};

  if (roleConfig.baseTools.includes("read")) {
    baseToolsOverride.read = wrap(createReadTool(cwd, toolsConfig.read));
  }
  if (roleConfig.baseTools.includes("bash")) {
    baseToolsOverride.bash = wrap(createBashTool(cwd, toolsConfig.bash.shellPath));
  }
  if (roleConfig.baseTools.includes("write")) {
    baseToolsOverride.write = wrap(createWriteTool(cwd));
  }
  // Note: "edit" was removed in Phase 1; patch/multi_patch are custom tools below.

  // --- Custom tools (from roleConfig.customTools) ---
  const customTools: ToolDefinition[] = [];
  let ownAdapter: InstrMCPAdapter | null = null;

  // File-ergonomics tools
  if (roleConfig.customTools.includes("patch")) {
    customTools.push(wrapDef(createPatchTool(cwd, snapshots, toolsConfig.patch.validation)));
  }
  if (roleConfig.customTools.includes("multi_patch")) {
    customTools.push(wrapDef(createMultiPatchTool(cwd, snapshots, toolsConfig.patch.validation)));
  }
  if (roleConfig.customTools.includes("fs_search")) {
    customTools.push(wrapDef(createFsSearchTool(cwd, toolsConfig.search)));
  }
  if (roleConfig.customTools.includes("find_files")) {
    customTools.push(wrapDef(createFindFilesTool(cwd, toolsConfig.findFiles)));
  }

  // instrMCP proxy (role-dependent access)
  if (roleConfig.customTools.includes("instrmcp")) {
    if (roleConfig.mcpAccess === "own-readwrite") {
      if (mcpConfig && (mcpConfig.url || mcpConfig.command)) {
        ownAdapter = new InstrMCPAdapterClass(mcpConfig);
        try {
          await ownAdapter.connect();
        } catch {
          // Degrade gracefully
        }
        customTools.push(wrapDef(createInstrMCPProxyTool(ownAdapter)));
      } else {
        customTools.push(wrapDef(createInstrMCPProxyTool(null)));
      }
    } else if (roleConfig.mcpAccess === "shared-readonly") {
      customTools.push(wrapDef(createReadOnlyInstrMCPProxy(parentAdapter)));
    }
  }

  if (roleConfig.customTools.includes("safety_check")) {
    customTools.push(createSafetyCheckTool()); // intentionally NOT wrapped (in neverReflectTools default)
  }

  if (roleConfig.customTools.includes("memory_search")) {
    customTools.push(wrapDef(createMemorySearchTool(memoryManager)));
  }

  if (roleConfig.customTools.includes("sem_search") && indexer) {
    customTools.push(wrapDef(createSemSearchTool(indexer)));
  }

  if (roleConfig.customTools.includes("submit_result")) {
    customTools.push(wrapDef(createSubmitResultTool(resultCallback)));
  }

  if (roleConfig.customTools.includes("plan")) {
    customTools.push(wrapDef(createPlanTool(workspaceDir)));
  }

  return { baseToolsOverride, customTools, ownAdapter };
}

/**
 * Create a read-only instrMCP proxy that blocks write operations.
 * (Body unchanged from previous version — preserved verbatim.)
 */
function createReadOnlyInstrMCPProxy(adapter: InstrMCPAdapter | null): ToolDefinition {
  const fullProxy = createInstrMCPProxyTool(adapter);

  return {
    ...fullProxy,
    name: "instrmcp",
    description:
      fullProxy.description + " (READ-ONLY: write operations are blocked for this subagent role.)",
    async execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) {
      if (params.param_hide !== undefined || params.param_show !== undefined) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "read_only_access",
              message: "param_hide and param_show are blocked for read-only subagent roles.",
            }),
          }],
          details: {},
        };
      }
      if (params.tool !== undefined && !adapter) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "read_only_access",
              message: "Cannot verify tool annotations — instrMCP adapter not connected.",
            }),
          }],
          details: {},
        };
      }
      if (params.tool !== undefined && adapter) {
        const toolName = params.tool as string;
        const annotations = adapter.getAnnotations().get(toolName);
        if (!isReadOnlyTool(annotations)) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "read_only_access",
                tool: toolName,
                message: `Tool "${toolName}" is not read-only and is blocked for this subagent role. ` +
                  "Only tools with readOnlyHint: true can be called.",
              }),
            }],
            details: {},
          };
        }
      }
      return fullProxy.execute(toolCallId, params, signal, onUpdate as any, ctx as any);
    },
  } as ToolDefinition;
}
