/**
 * delegate tool — parent-facing tool for spawning subagents.
 * Delegates a task to a role-specific subagent (scout, worker, analyst, planner).
 * Can be wrapped with wrapToolDefinitionForBackground for async execution.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { SubagentRunner } from "../subagent/runner.js";
import type { SubagentRole, SubagentResult } from "../subagent/types.js";

/**
 * Create the delegate tool for the parent agent.
 * Spawns a role-specific subagent, runs it to completion, and returns structured results.
 */
export function createDelegateTool(runner: SubagentRunner): ToolDefinition {
  const params = Type.Object({
    role: Type.Union(
      [
        Type.Literal("scout"),
        Type.Literal("worker"),
        Type.Literal("analyst"),
        Type.Literal("planner"),
      ],
      {
        description:
          "Subagent role. " +
          "'scout': explore instruments, discover parameters, query databases (read-only). " +
          "'worker': execute measurements safely with full instrument access. " +
          "'analyst': analyze data with Python, create plots, extract insights. " +
          "'planner': design measurement plans, analyze safety constraints.",
      }
    ),
    task: Type.String({
      description:
        "Clear, specific task description for the subagent. " +
        "Include what you want done, any constraints, and expected deliverables.",
    }),
    context: Type.Optional(
      Type.String({
        description:
          "Optional context from the current conversation to pass to the subagent. " +
          "Include relevant instrument names, parameter values, or prior findings.",
      })
    ),
  });

  return {
    name: "delegate",
    label: "Delegate",
    description:
      "Delegate a task to a specialized subagent. " +
      "The subagent runs in isolation with role-specific tools and returns structured findings. " +
      "Use 'scout' for exploration, 'worker' for measurements, 'analyst' for data analysis, 'planner' for planning.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const role = p.role as SubagentRole;

      try {
        const result: SubagentResult = await runner.run({
          role,
          task: p.task,
          context: p.context,
        });

        // Return compact summary (~200 tokens)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(formatResult(result), null, 2),
            },
          ],
          details: {},
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                role,
                status: "error",
                error: errorMsg,
                message: `Subagent (${role}) failed: ${errorMsg}`,
              }),
            },
          ],
          details: {},
        };
      }
    },
  } as ToolDefinition;
}

/** Format SubagentResult into a compact summary for the parent. */
function formatResult(result: SubagentResult): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    role: result.role,
    status: result.status,
    findings: result.findings,
  };

  if (result.warnings.length > 0) {
    summary.warnings = result.warnings;
  }
  if (result.dataPaths.length > 0) {
    summary.dataPaths = result.dataPaths;
  }
  if (result.errorMessage) {
    summary.error = result.errorMessage;
  }

  summary.usage = `${(result.tokenUsage.totalTokens / 1000).toFixed(1)}k tokens, ${result.tokenUsage.turns} turns`;
  summary.transcript = result.transcriptPath;

  return summary;
}
