/**
 * Tool factory for subagent roles.
 * Creates role-scoped base tools and custom tools based on RoleConfig.
 * Handles read-only MCP wrapper, memory_search-only, and submit_result injection.
 */

import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { MCPServerConfig } from "../config.js";
import type { MemoryManager } from "../memory/index.js";
import type { RoleConfig } from "./types.js";
import type { SubmitResultPayload } from "../tools/submit-result.js";
import { createReadTool } from "../tools/read.js";
import { createBashTool } from "../tools/bash.js";
import { createEditTool } from "../tools/edit.js";
import { createWriteTool } from "../tools/write.js";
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
  resultCallback: (payload: SubmitResultPayload) => void;
  workspaceDir: string;
}

/**
 * Create role-scoped tools for a subagent.
 * Returns base tools, custom tools, and an optional own MCP adapter to dispose.
 */
export async function createSubagentTools(
  roleConfig: RoleConfig,
  deps: ToolFactoryDeps,
): Promise<SubagentToolSet> {
  const { cwd, parentAdapter, mcpConfig, memoryManager, resultCallback, workspaceDir } = deps;

  // --- Base tools (from roleConfig.baseTools) ---
  const baseToolsOverride: Record<string, AgentTool> = {};

  if (roleConfig.baseTools.includes("read")) {
    baseToolsOverride.read = createReadTool(cwd);
  }
  if (roleConfig.baseTools.includes("bash")) {
    baseToolsOverride.bash = createBashTool(cwd);
  }
  if (roleConfig.baseTools.includes("edit")) {
    baseToolsOverride.edit = createEditTool(cwd);
  }
  if (roleConfig.baseTools.includes("write")) {
    baseToolsOverride.write = createWriteTool(cwd);
  }

  // --- Custom tools (from roleConfig.customTools) ---
  const customTools: ToolDefinition[] = [];
  let ownAdapter: InstrMCPAdapter | null = null;

  // instrMCP proxy (role-dependent access)
  if (roleConfig.customTools.includes("instrmcp")) {
    if (roleConfig.mcpAccess === "own-readwrite") {
      // Worker: create own adapter with full read-write access
      if (mcpConfig && (mcpConfig.url || mcpConfig.command)) {
        ownAdapter = new InstrMCPAdapterClass(mcpConfig);
        try {
          await ownAdapter.connect();
        } catch {
          // Degrade gracefully — adapter will be null-ish but connected flag is false
        }
        customTools.push(createInstrMCPProxyTool(ownAdapter));
      } else {
        customTools.push(createInstrMCPProxyTool(null));
      }
    } else if (roleConfig.mcpAccess === "shared-readonly") {
      // Scout/Analyst/Planner: read-only wrapper around parent's adapter
      customTools.push(createReadOnlyInstrMCPProxy(parentAdapter));
    }
    // mcpAccess === "none": no instrmcp tool
  }

  // safety_check
  if (roleConfig.customTools.includes("safety_check")) {
    customTools.push(createSafetyCheckTool());
  }

  // memory_search (read-only, uses parent's MemoryManager)
  if (roleConfig.customTools.includes("memory_search")) {
    customTools.push(createMemorySearchTool(memoryManager));
  }

  // submit_result (always included for subagents)
  if (roleConfig.customTools.includes("submit_result")) {
    customTools.push(createSubmitResultTool(resultCallback));
  }

  // plan (planner only — produces immutable versioned plan files)
  // Intentionally a sibling factory call rather than the facade's planning.tools.plan:
  // subagents are spawned in isolated context and createPlanTool is stateless (file-writing only).
  if (roleConfig.customTools.includes("plan")) {
    customTools.push(createPlanTool(workspaceDir));
  }

  return { baseToolsOverride, customTools, ownAdapter };
}

/**
 * Create a read-only instrMCP proxy that blocks write operations.
 * Allows: status, search, describe, resources, resource_uri, param_config
 * Allows: call — only for tools with readOnlyHint: true
 * Blocks: param_hide, param_show, call for non-read-only tools
 */
function createReadOnlyInstrMCPProxy(adapter: InstrMCPAdapter | null): ToolDefinition {
  // Wrap the full proxy tool, intercepting write operations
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
      // Block param_hide and param_show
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

      // Block tool calls when adapter is null (can't verify annotations)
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

      // Block non-read-only tool calls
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

      // Allow through to the full proxy
      return fullProxy.execute(toolCallId, params, signal, onUpdate as any, ctx as any);
    },
  } as ToolDefinition;
}
