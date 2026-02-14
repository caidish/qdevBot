/**
 * Plan mode sandbox — wraps base tools to enforce write restrictions.
 *
 * During plan mode, only the plan file (inside the plans directory) can be
 * written to. All other write/edit operations are blocked with a clear error.
 * Bash is restricted to read-only commands.
 */

import { resolve, normalize } from "path";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { TSchema, Static } from "@sinclair/typebox";
import type { PlanManager } from "./manager.js";

/** Build a rejection result for plan mode sandbox violations. */
function blocked(reason: string): AgentToolResult<any> {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "plan_mode_restricted",
          message: reason,
          hint: "You are in plan mode. Only the plan file can be modified. Use exit_plan_mode to leave plan mode first.",
        }),
      },
    ],
    details: {},
  };
}

/**
 * Check whether a file path is inside the plans directory.
 * Resolves relative paths against cwd and normalizes to prevent traversal.
 */
function isInsidePlansDir(filePath: string, plansDir: string, cwd: string): boolean {
  const resolved = normalize(resolve(cwd, filePath));
  const normalizedPlansDir = normalize(plansDir);
  return resolved.startsWith(normalizedPlansDir + "/") || resolved === normalizedPlansDir;
}

/**
 * Wrap the write tool so it only writes to the plans directory during plan mode.
 * Outside plan mode the tool behaves normally.
 */
export function wrapWriteForPlanMode(
  tool: AgentTool<any, any>,
  planManager: PlanManager,
  cwd: string,
): AgentTool<any, any> {
  const originalExecute = tool.execute.bind(tool);

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: any,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<any>,
    ) => {
      if (planManager.inPlanMode) {
        const filePath: string = params.path || params.file_path || "";
        if (!isInsidePlansDir(filePath, planManager.plansDir, cwd)) {
          return blocked(
            `Cannot write to "${filePath}" during plan mode. ` +
            `Only files inside ${planManager.plansDir}/ can be modified.`,
          );
        }
      }
      return originalExecute(toolCallId, params, signal, onUpdate);
    },
  };
}

/**
 * Wrap the edit tool so it only edits files inside the plans directory during plan mode.
 */
export function wrapEditForPlanMode(
  tool: AgentTool<any, any>,
  planManager: PlanManager,
  cwd: string,
): AgentTool<any, any> {
  const originalExecute = tool.execute.bind(tool);

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: any,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<any>,
    ) => {
      if (planManager.inPlanMode) {
        const filePath: string = params.path || params.file_path || "";
        if (!isInsidePlansDir(filePath, planManager.plansDir, cwd)) {
          return blocked(
            `Cannot edit "${filePath}" during plan mode. ` +
            `Only files inside ${planManager.plansDir}/ can be modified.`,
          );
        }
      }
      return originalExecute(toolCallId, params, signal, onUpdate);
    },
  };
}

/**
 * Wrap the bash tool to block execution during plan mode.
 * Bash is fully blocked because reliably distinguishing read-only commands
 * from destructive ones is not feasible (pipes, subshells, aliases, etc.).
 */
export function wrapBashForPlanMode(
  tool: AgentTool<any, any>,
  planManager: PlanManager,
): AgentTool<any, any> {
  const originalExecute = tool.execute.bind(tool);

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: any,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<any>,
    ) => {
      if (planManager.inPlanMode) {
        return blocked(
          "Bash is not available during plan mode. " +
          "Use the read tool to inspect files, or instrmcp (status/search/describe) to explore instruments.",
        );
      }
      return originalExecute(toolCallId, params, signal, onUpdate);
    },
  };
}
