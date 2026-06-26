/**
 * Prompt builder for subagent roles.
 * Builds role-specific system prompts from RoleConfig.promptBody + workspace files.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { RoleConfig } from "./types.js";
import { buildMCPSection } from "../prompts/sections/mcp.js";
import type { InstrumentInventoryEntry, MCPToolInfo, ToolAnnotations } from "../mcp/types.js";

export interface SubagentPromptMCPContext {
  mcpToolNames: string[];
  mcpToolSchemas?: MCPToolInfo[];
  mcpInstrumentInventory?: InstrumentInventoryEntry[];
  mcpAnnotations?: Map<string, ToolAnnotations>;
  disabledTools?: Set<string>;
}

export function buildSubagentPrompt(
  roleConfig: RoleConfig,
  workspaceDir: string,
  _task: string,
  _context?: string,
  mcpContext?: SubagentPromptMCPContext,
): string {
  const sections: string[] = [];

  // 1. Role prompt body (from frontmatter file)
  const body = roleConfig.promptBody.trim();
  const resolvedBody = body.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
  sections.push(resolvedBody.length > 0 ? resolvedBody : `# ${roleConfig.label}`);

  // 2. Workspace files subset
  for (const fileName of roleConfig.workspaceFiles) {
    const filePath = join(workspaceDir, fileName);
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf-8").trim();
      const resolved = content.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
      sections.push(`<!-- ${fileName} -->\n${resolved}`);
    }
  }

  // 3. Tool listing
  const toolList = [...roleConfig.baseTools, ...roleConfig.customTools].join(", ");
  sections.push(`## Available Tools\n\nYou have access to: ${toolList}`);

  if (roleConfig.customTools.includes("instrmcp") && mcpContext) {
    sections.push(buildMCPSection(
      mcpContext.mcpToolNames,
      mcpContext.mcpAnnotations,
      mcpContext.disabledTools,
      mcpContext.mcpToolSchemas,
      mcpContext.mcpInstrumentInventory,
    ));
  }

  // 4. Submit result instructions
  sections.push(SUBMIT_RESULT_INSTRUCTIONS);

  // 5. Budget notice
  sections.push(
    `## Budget\n\n` +
    `You have a token budget of ${roleConfig.maxTokens.toLocaleString()} tokens and a maximum of ${roleConfig.maxTurns} turns. ` +
    `Work efficiently. If you are running low on budget, call submit_result with status "partial" and summarize your progress so far.`,
  );

  return sections.join("\n\n---\n\n");
}

export function buildTaskMessage(task: string, context?: string): string {
  const parts: string[] = [`## Task\n\n${task}`];
  if (context) parts.push(`## Context from Parent\n\n${context}`);
  parts.push(
    "## Instructions\n\n" +
    "1. Complete the task described above.\n" +
    "2. When done, call the `submit_result` tool with your findings.\n" +
    "3. If you cannot complete the task fully, call `submit_result` with status `partial` and describe what you found so far.",
  );
  return parts.join("\n\n");
}

const SUBMIT_RESULT_INSTRUCTIONS = `## Result Submission

You MUST call the \`submit_result\` tool exactly once before finishing your task. This is how your findings are returned to the parent agent.

Fields:
- **status**: "completed" if task is fully done, "partial" if you ran out of budget or couldn't finish, "error" if a critical failure occurred.
- **findings**: List of key findings, results, or observations. Each entry should be a concise sentence.
- **warnings**: Any safety concerns, unexpected values, or issues encountered.
- **data_paths**: File paths to data files you created or referenced.
- **error_message**: (only if status is "error") Describe the failure and any partial progress.`;
