/**
 * submit_result tool — subagent-only tool for structured result capture.
 * The subagent calls this tool to return structured findings to the parent.
 * A callback fires immediately when called, capturing the result without parsing.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";

/** Fields captured by submit_result (subset of SubagentResult). */
export interface SubmitResultPayload {
  status: "completed" | "partial" | "error";
  findings: string[];
  warnings: string[];
  dataPaths: string[];
  errorMessage?: string;
}

/**
 * Create the submit_result tool for a subagent.
 * Only given to subagents, never to the parent agent.
 * When called, the resultCallback fires with the structured payload.
 */
export function createSubmitResultTool(
  resultCallback: (payload: SubmitResultPayload) => void,
): ToolDefinition {
  const params = Type.Object({
    status: Type.Union(
      [
        Type.Literal("completed"),
        Type.Literal("partial"),
        Type.Literal("error"),
      ],
      {
        description:
          "Task status: 'completed' if fully done, 'partial' if ran out of budget or couldn't finish, 'error' if a critical failure occurred.",
      }
    ),
    findings: Type.Array(Type.String(), {
      description:
        "List of key findings, results, or observations. Each entry should be a concise sentence.",
    }),
    warnings: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "List of warnings or concerns (e.g., safety issues, unexpected values).",
      })
    ),
    data_paths: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "List of file paths to data files created or referenced (e.g., database paths, plot files).",
      })
    ),
    error_message: Type.Optional(
      Type.String({
        description:
          "Error description if status is 'error'. Include root cause and any partial progress.",
      })
    ),
  });

  return {
    name: "submit_result",
    label: "Submit Result",
    description:
      "Submit your structured findings back to the parent agent. " +
      "You MUST call this tool exactly once before finishing your task. " +
      "Include all key findings, any warnings, and paths to data files you created.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const payload: SubmitResultPayload = {
        status: p.status,
        findings: p.findings,
        warnings: p.warnings || [],
        dataPaths: p.data_paths || [],
        errorMessage: p.error_message,
      };

      // Fire the callback — runner captures this
      resultCallback(payload);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              acknowledged: true,
              message: "Result submitted successfully. You may now stop.",
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}
