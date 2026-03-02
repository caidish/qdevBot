/**
 * Subagent system type definitions.
 * Defines roles, configurations, results, and run options for delegated subagents.
 */

/** Available subagent roles — each with tailored tools and prompts. */
export type SubagentRole = "scout" | "worker" | "analyst" | "planner";

/** MCP access control mode for a subagent role. */
export type MCPAccessMode = "shared-readonly" | "own-readwrite" | "none";

/** Configuration for a single subagent role. */
export interface RoleConfig {
  role: SubagentRole;
  label: string;
  /** Relative path within workspace/, e.g. "subagent/SCOUT.md". */
  promptFile: string;
  /** Workspace markdown files to include in the subagent system prompt. */
  workspaceFiles: string[];
  /** Pi-Agent base tools: "read", "bash", "write". */
  baseTools: string[];
  /** Custom tools: "instrmcp", "memory_search", "safety_check", "submit_result". */
  customTools: string[];
  mcpAccess: MCPAccessMode;
  /** Turn ceiling (not the primary budget). */
  maxTurns: number;
  /** Primary budget constraint — token limit. */
  maxTokens: number;
  /** Override parent model (format: "provider/modelId"). */
  model?: string;
  thinkingLevel?: string;
}

/** Structured result returned by a subagent to the parent. */
export interface SubagentResult {
  role: SubagentRole;
  task: string;
  status: "completed" | "partial" | "error";
  findings: string[];
  warnings: string[];
  dataPaths: string[];
  tokenUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    turns: number;
  };
  transcriptPath: string;
  errorMessage?: string;
}

/** Options for SubagentRunner.run(). */
export interface SubagentRunOptions {
  /** Role to run as. */
  role: SubagentRole;
  /** Task description for the subagent. */
  task: string;
  /** Optional free-form context string. */
  context?: string;
  /** Override role config. */
  roleOverrides?: Partial<RoleConfig>;
}

/** User-facing subagent configuration in setting.json. */
export interface SubagentConfig {
  enabled: boolean;
  logDir: string;
  maxLogFiles: number;
  roles: Partial<Record<SubagentRole, Partial<RoleConfig>>>;
}
