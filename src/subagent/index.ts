/**
 * Subagent system — re-exports.
 */

export type {
  SubagentRole,
  MCPAccessMode,
  RoleConfig,
  SubagentResult,
  SubagentRunOptions,
  SubagentConfig,
} from "./types.js";

export { DEFAULT_ROLES, resolveRoleConfig } from "./role-registry.js";
export { TranscriptLogger } from "./transcript.js";
export { createSubagentTools, type SubagentToolSet, type ToolFactoryDeps } from "./tool-factory.js";
export { buildSubagentPrompt, buildTaskMessage } from "./prompt-builder.js";
export { SubagentRunner, type SubagentRunnerDeps } from "./runner.js";
