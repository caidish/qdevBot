/**
 * delegate tool — parallel subagent dispatch.
 * Takes tasks: [{role, task, context?}], runs them via DelegateOrchestrator,
 * returns an array of per-child structured summaries in input order.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { DelegateOrchestrator } from "../subagent/orchestrator.js";
import type { RoleConfig, SubagentResult } from "../subagent/types.js";

export function createDelegateTool(
  orchestrator: DelegateOrchestrator,
  roles: Map<string, RoleConfig>,
): ToolDefinition {
  const taskSchema = Type.Object({
    role: Type.String({
      description: "Role name (must match a workspace/agents/<role>.md frontmatter).",
    }),
    task: Type.String({
      description: "Clear, specific task description for this subagent.",
    }),
    context: Type.Optional(
      Type.String({
        description: "Optional context to pass to the subagent.",
      }),
    ),
  });

  const params = Type.Object({
    tasks: Type.Array(taskSchema, {
      minItems: 1,
      maxItems: 8,
      description:
        "List of subagent tasks to dispatch. Each runs in an isolated session. " +
        "Read-only roles run in parallel up to maxConcurrency. " +
        "Writer roles (mcpAccess=own-readwrite) run strictly sequentially. " +
        "Single-task delegations: pass a one-element array.",
    }),
    maxConcurrency: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 8,
        description: "Override the default concurrency cap for read-only roles (default 4).",
      }),
    ),
  });

  return {
    name: "delegate",
    label: "Delegate",
    description: buildDescription(roles),
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const results = await orchestrator.runMany(
        p.tasks.map(t => ({ role: t.role, task: t.task, context: t.context })),
        { roles },
        { maxConcurrency: p.maxConcurrency },
      );
      const text = JSON.stringify(results.map(formatResult), null, 2);
      return {
        content: [{ type: "text", text }],
        details: {},
      };
    },
  } as ToolDefinition;
}

function buildDescription(roles: Map<string, RoleConfig>): string {
  const lines: string[] = [
    "Delegate one or more tasks to specialized subagents.",
    "",
    "Available roles (defined in workspace/agents/):",
  ];
  for (const [name, cfg] of roles) {
    const blurb = firstLine(cfg.promptBody) || cfg.label;
    lines.push(`  ${name.padEnd(18)} — ${blurb}`);
  }
  lines.push("");
  lines.push("Concurrency: read-only roles run in parallel up to maxConcurrency (default 4, max 8).");
  lines.push("Writer roles (mcpAccess: own-readwrite) run strictly sequentially.");
  return lines.join("\n");
}

function firstLine(body: string): string {
  const lines = body.split("\n").map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith("#"));
  return lines[0] ?? "";
}

function formatResult(result: SubagentResult): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    role: result.role,
    status: result.status,
    findings: result.findings,
  };
  if (result.warnings.length > 0) summary.warnings = result.warnings;
  if (result.dataPaths.length > 0) summary.dataPaths = result.dataPaths;
  if (result.errorMessage) summary.error = result.errorMessage;
  summary.usage = `${(result.tokenUsage.totalTokens / 1000).toFixed(1)}k tokens, ${result.tokenUsage.turns} turns`;
  if (result.transcriptPath) summary.transcript = result.transcriptPath;
  return summary;
}
