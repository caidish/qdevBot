/**
 * Prompt builder for subagent roles.
 * Builds role-specific system prompts from workspace files and role prompt templates.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { RoleConfig } from "./types.js";

/**
 * Build a system prompt for a subagent role.
 * Combines: role-specific prompt file + subset of workspace files + tool listing + submit_result instructions.
 */
export function buildSubagentPrompt(
  roleConfig: RoleConfig,
  workspaceDir: string,
  task: string,
  context?: string,
): string {
  const sections: string[] = [];

  // 1. Role-specific prompt (from workspace/subagent/ROLE.md)
  const rolePromptPath = join(workspaceDir, roleConfig.promptFile);
  if (existsSync(rolePromptPath)) {
    const rolePrompt = readFileSync(rolePromptPath, "utf-8").trim();
    const resolvedRolePrompt = rolePrompt.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
    sections.push(resolvedRolePrompt);
  } else {
    sections.push(buildFallbackRolePrompt(roleConfig));
  }

  // 2. Workspace files subset
  for (const fileName of roleConfig.workspaceFiles) {
    const filePath = join(workspaceDir, fileName);
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf-8").trim();
      // Replace {WORKSPACE_DIR} placeholders
      const resolved = content.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
      sections.push(`<!-- ${fileName} -->\n${resolved}`);
    }
  }

  // 3. Tool listing
  const toolList = [...roleConfig.baseTools, ...roleConfig.customTools].join(", ");
  sections.push(`## Available Tools\n\nYou have access to: ${toolList}`);

  // 4. Submit result instructions
  sections.push(SUBMIT_RESULT_INSTRUCTIONS);

  // 5. Budget notice
  sections.push(
    `## Budget\n\n` +
    `You have a token budget of ${roleConfig.maxTokens.toLocaleString()} tokens and a maximum of ${roleConfig.maxTurns} turns. ` +
    `Work efficiently. If you are running low on budget, call submit_result with status "partial" and summarize your progress so far.`
  );

  // Combine all sections
  return sections.join("\n\n---\n\n");
}

/**
 * Build the task message to send to the subagent.
 * This is the first user message in the subagent's conversation.
 */
export function buildTaskMessage(task: string, context?: string): string {
  const parts: string[] = [`## Task\n\n${task}`];

  if (context) {
    parts.push(`## Context from Parent\n\n${context}`);
  }

  parts.push(
    "## Instructions\n\n" +
    "1. Complete the task described above.\n" +
    "2. When done, call the `submit_result` tool with your findings.\n" +
    "3. If you cannot complete the task fully, call `submit_result` with status `partial` and describe what you found so far."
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

/**
 * Fallback role prompt when workspace/subagent/ROLE.md doesn't exist.
 */
function buildFallbackRolePrompt(roleConfig: RoleConfig): string {
  const descriptions: Record<string, string> = {
    scout:
      "You are a Scout subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to explore available instruments, discover parameters, query databases, " +
      "and report what you find. You do NOT execute measurements — only observe and report.",
    worker:
      "You are a Worker subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to execute measurements safely, following established safety protocols. " +
      "Always perform safety checks before any sweep. Monitor compliance throughout.",
    analyst:
      "You are an Analyst subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to analyze measurement data using Python, perform curve fitting, " +
      "create visualizations, and extract physical insights from experimental results.",
    planner:
      "You are a Planner subagent for qdevBot, a quantum device measurement system. " +
      "Your job is to design measurement plans, analyze safety constraints, " +
      "select parameters, and create step-by-step protocols for characterization tasks.",
  };

  return `# ${roleConfig.label} Subagent\n\n${descriptions[roleConfig.role] || "You are a subagent for qdevBot."}`;
}
