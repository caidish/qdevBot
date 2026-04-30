/**
 * Role registry — frontmatter-aware loader for workspace/agents/*.md.
 * Reads YAML frontmatter + markdown body, validates, falls back to
 * KNOWN_DEFAULT_ROLES when files are missing or malformed.
 */

import { readdirSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import matter from "gray-matter";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { RoleConfig, SubagentConfig, SubagentRole } from "./types.js";

const FrontmatterSchema = Type.Object({
  role: Type.String(),
  label: Type.String(),
  baseTools: Type.Array(Type.String()),
  customTools: Type.Array(Type.String()),
  mcpAccess: Type.Union([
    Type.Literal("shared-readonly"),
    Type.Literal("own-readwrite"),
    Type.Literal("none"),
  ]),
  maxTurns: Type.Integer({ minimum: 1 }),
  maxTokens: Type.Integer({ minimum: 1 }),
  workspaceFiles: Type.Optional(Type.Array(Type.String())),
  model: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
});

type Frontmatter = Static<typeof FrontmatterSchema>;

/** Hardcoded fallback for the 4 original roles (scout/worker/analyst/planner). */
export const KNOWN_DEFAULT_ROLES: Record<string, RoleConfig> = {
  scout: {
    role: "scout",
    label: "Scout",
    workspaceFiles: ["SOUL.md", "INSTRUMENTS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are a Scout subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to explore available instruments, discover parameters, query databases, " +
      "and report what you find. You do NOT execute measurements — only observe and report.",
  },
  worker: {
    role: "worker",
    label: "Worker",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read", "bash", "write"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "own-readwrite",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are a Worker subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to execute measurements safely, following established safety protocols. " +
      "Always perform safety checks before any sweep. Monitor compliance throughout.",
  },
  analyst: {
    role: "analyst",
    label: "Analyst",
    workspaceFiles: ["SOUL.md", "TOOLS.md"],
    baseTools: ["read", "bash", "write"],
    customTools: ["patch", "multi_patch", "fs_search", "find_files", "instrmcp", "safety_check", "memory_search", "submit_result"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are an Analyst subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to analyze measurement data using Python, perform curve fitting, " +
      "create visualizations, and extract physical insights from experimental results.",
  },
  planner: {
    role: "planner",
    label: "Planner",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result", "plan"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
    promptBody:
      "You are a Planner subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to design measurement plans, analyze safety constraints, " +
      "select parameters, and create step-by-step protocols for characterization tasks.",
  },
};

export interface LoadRolesResult {
  roles: Map<string, RoleConfig>;
  warnings: string[];
}

/**
 * Read every workspace/agents/*.md, parse frontmatter, return Map<role,RoleConfig>.
 * Missing files for known roles fall back to KNOWN_DEFAULT_ROLES; new roles are skipped.
 */
export function loadRoles(workspaceDir: string): LoadRolesResult {
  const roles = new Map<string, RoleConfig>();
  const warnings: string[] = [];

  // Seed with hardcoded fallbacks for known roles
  for (const [name, cfg] of Object.entries(KNOWN_DEFAULT_ROLES)) {
    roles.set(name, { ...cfg });
  }

  const agentsDir = join(workspaceDir, "agents");
  if (!existsSync(agentsDir)) {
    warnings.push(`workspace/agents/ not found at ${agentsDir}; using built-in role defaults`);
    return { roles, warnings };
  }

  for (const dirent of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!dirent.isFile() || !dirent.name.endsWith(".md")) continue;
    const filePath = join(agentsDir, dirent.name);
    let parsed: matter.GrayMatterFile<string>;
    try {
      parsed = matter(readFileSync(filePath, "utf8"));
    } catch (err) {
      warnings.push(`agents/${dirent.name}: failed to parse frontmatter (${(err as Error).message}); ignored`);
      continue;
    }

    const fm = parsed.data as unknown;
    if (!Value.Check(FrontmatterSchema, fm)) {
      const errs = [...Value.Errors(FrontmatterSchema, fm)].slice(0, 3).map(e => `${e.instancePath}: ${e.message}`).join("; ");
      warnings.push(`agents/${dirent.name}: frontmatter schema invalid (${errs}); ignored`);
      continue;
    }

    const data = fm as Frontmatter;
    const config: RoleConfig = {
      role: data.role,
      label: data.label,
      workspaceFiles: data.workspaceFiles ?? [],
      baseTools: data.baseTools,
      customTools: data.customTools,
      mcpAccess: data.mcpAccess,
      maxTurns: data.maxTurns,
      maxTokens: data.maxTokens,
      model: data.model,
      thinkingLevel: data.thinkingLevel,
      promptBody: parsed.content.trim(),
    };
    if (!config.promptBody) {
      warnings.push(`agents/${dirent.name}: body is empty; keeping built-in prompt for role '${data.role}'`);
      continue;
    }
    roles.set(data.role, config);
  }

  return { roles, warnings };
}

/**
 * Resolve a role config by merging loaded map with overrides.
 * Returns null if the role is not loaded and has no KNOWN_DEFAULT_ROLES entry.
 */
export function resolveRoleConfig(
  role: SubagentRole,
  loaded: Map<string, RoleConfig>,
  configOverrides?: SubagentConfig["roles"],
  runtimeOverrides?: Partial<RoleConfig>,
): RoleConfig | null {
  const base = loaded.get(role);
  if (!base) return null;

  const merged: RoleConfig = { ...base };
  const userOverrides = configOverrides?.[role];
  if (userOverrides) Object.assign(merged, stripUndefined(userOverrides));
  if (runtimeOverrides) Object.assign(merged, stripUndefined(runtimeOverrides));
  merged.role = role;
  return merged;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) (result as Record<string, unknown>)[key] = value;
  }
  return result;
}
