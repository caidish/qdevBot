/**
 * Subagent system type definitions.
 * Defines roles, configurations, results, and run options for delegated subagents.
 */

/** Subagent role name. Open string — defined by workspace/agents/<role>.md frontmatter. */
export type SubagentRole = string;

/** MCP access control mode for a subagent role. */
export type MCPAccessMode = "shared-readonly" | "own-readwrite" | "none";

/** Configuration for a single subagent role. */
export interface RoleConfig {
  role: SubagentRole;
  label: string;
  /** Workspace markdown files to inline into the subagent system prompt. */
  workspaceFiles: string[];
  /** Pi-Agent base tools: "read", "bash", "write". */
  baseTools: string[];
  /** Custom tools: e.g., "instrmcp", "memory_search", "safety_check", "submit_result". */
  customTools: string[];
  mcpAccess: MCPAccessMode;
  /** Turn ceiling (not the primary budget). */
  maxTurns: number;
  /** Primary budget constraint — token limit. */
  maxTokens: number;
  /** Override parent model (format: "provider/modelId"). */
  model?: string;
  thinkingLevel?: string;
  /** Markdown body of the role file — becomes the system prompt. */
  promptBody: string;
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
  role: SubagentRole;
  task: string;
  context?: string;
  roleOverrides?: Partial<RoleConfig>;
}

/** User-facing subagent configuration in setting.json. */
export interface SubagentConfig {
  enabled: boolean;
  logDir: string;
  maxLogFiles: number;
  /** Optional global default for parallel-delegate concurrency cap. Default 4. */
  maxConcurrency?: number;
  roles: Partial<Record<string, Partial<RoleConfig>>>;
}
