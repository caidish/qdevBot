/**
 * Role registry for subagent roles.
 * DEFAULT_ROLES defines the 4 built-in roles; resolveRoleConfig merges user overrides.
 */

import type { SubagentRole, RoleConfig, SubagentConfig } from "./types.js";

/** Default configurations for all 4 subagent roles. */
export const DEFAULT_ROLES: Record<SubagentRole, RoleConfig> = {
  scout: {
    role: "scout",
    label: "Scout",
    promptFile: "subagent/SCOUT.md",
    workspaceFiles: ["SOUL.md", "INSTRUMENTS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
  },
  worker: {
    role: "worker",
    label: "Worker",
    promptFile: "subagent/WORKER.md",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read", "bash", "write"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "own-readwrite",
    maxTurns: 100,
    maxTokens: 200_000,
  },
  analyst: {
    role: "analyst",
    label: "Analyst",
    promptFile: "subagent/ANALYST.md",
    workspaceFiles: ["SOUL.md", "TOOLS.md"],
    baseTools: ["read", "bash", "write"],
    customTools: ["patch", "multi_patch", "fs_search", "find_files", "instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
  },
  planner: {
    role: "planner",
    label: "Planner",
    promptFile: "subagent/PLANNER.md",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result", "plan"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
  },
};

/**
 * Resolve a role config by merging defaults with user overrides from SubagentConfig.
 * Overrides from SubagentConfig.roles[role] and runtime roleOverrides are applied in order.
 */
export function resolveRoleConfig(
  role: SubagentRole,
  configOverrides?: SubagentConfig["roles"],
  runtimeOverrides?: Partial<RoleConfig>,
): RoleConfig {
  const base = { ...DEFAULT_ROLES[role] };
  const userOverrides = configOverrides?.[role];

  // Merge user config overrides
  if (userOverrides) {
    Object.assign(base, stripUndefined(userOverrides));
  }

  // Merge runtime overrides (from SubagentRunOptions.roleOverrides)
  if (runtimeOverrides) {
    Object.assign(base, stripUndefined(runtimeOverrides));
  }

  // Ensure role field is always correct
  base.role = role;

  return base;
}

/** Remove undefined values so Object.assign doesn't overwrite with undefined. */
function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}
