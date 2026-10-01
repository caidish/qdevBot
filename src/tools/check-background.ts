/**
 * check_background tool — query and wait for background tool executions.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BackgroundTaskManager } from "../background/manager.js";

/**
 * Extract readable text from a stored tool result.
 * The manager stores the raw AgentToolResult: { content: [{type: "text", text: "..."}], details: {} }
 * We unwrap it so the agent sees the actual data, not the nested wrapper.
 */
function unwrapResult(result: unknown): unknown {
  if (result == null) return null;
  if (typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    const textParts = (obj.content as Array<Record<string, unknown>>)
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => {
        // Try to parse JSON text back to object for cleaner output
        try {
          return JSON.parse(c.text as string);
        } catch {
          return c.text;
        }
      });
    if (textParts.length === 1) return textParts[0];
    if (textParts.length > 1) return textParts;
  }
  return result;
}

export function createCheckBackgroundTool(manager: BackgroundTaskManager): ToolDefinition {
  const params = Type.Object({
    task_id: Type.Optional(
      Type.String({
        description: "Background task ID (e.g., 'bg-001') to check or wait for.",
      })
    ),
    list: Type.Optional(
      Type.Boolean({
        description: "Set to true to list all background tasks with their status and duration.",
      })
    ),
    wait: Type.Optional(
      Type.Boolean({
        description: "Set to true to block until the specified task completes. Requires task_id.",
      })
    ),
    wait_timeout: Type.Optional(
      Type.Number({
        description: "Seconds to wait when wait=true. Default: 15; capped at 30 so the Agent remains responsive.",
      })
    ),
  });

  return {
    name: "check_background",
    label: "Check Background",
    description:
      "Check status of background tool executions, list all background tasks, or wait for a task to complete. " +
      "Use this after a tool has been moved to background (either by timeout or manual Ctrl+B). " +
      "Common patterns: { list: true } to see all tasks, { task_id: 'bg-001' } to check one, " +
      "{ task_id: 'bg-001', wait: true } to block until done.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
      signal?: AbortSignal,
    ): Promise<AgentToolResult<unknown>> {
      // List all tasks
      if (p.list) {
        const summaries = manager.getSummaries();
        if (summaries.length === 0) {
          return ok({ tasks: [], message: "No background tasks." });
        }
        const tasks = summaries.map((s) => ({
          id: s.id,
          tool: s.toolName,
          status: s.status,
          duration: s.durationMs != null ? `${(s.durationMs / 1000).toFixed(1)}s` : "running",
        }));
        return ok({ tasks, count: tasks.length });
      }

      // Check or wait for specific task
      if (p.task_id) {
        const task = manager.get(p.task_id);
        if (!task) {
          return ok({ error: `No background task found with ID '${p.task_id}'.` });
        }

        // Wait mode
        if (p.wait) {
          const waitSeconds = Math.max(0, Math.min(p.wait_timeout ?? 15, 30));
          const completed = await manager.waitFor(p.task_id, waitSeconds * 1000, signal);
          if (!completed) {
            return ok({ error: `Task '${p.task_id}' not found.` });
          }
          if (completed.status === "running") {
            return ok({
              task_id: p.task_id,
              status: "running",
              message: signal?.aborted
                ? "Wait cancelled. The background task can be checked again later."
                : `Task still running after ${waitSeconds}s. Continue useful work or check again later.`,
            });
          }
          return ok({
            task_id: completed.id,
            tool: completed.toolName,
            status: completed.status,
            duration: completed.completedAt
              ? `${((completed.completedAt - completed.startedAt) / 1000).toFixed(1)}s`
              : undefined,
            result: unwrapResult(completed.result),
            isError: completed.isError || false,
          });
        }

        // Non-blocking check
        return ok({
          task_id: task.id,
          tool: task.toolName,
          status: task.status,
          duration: task.completedAt
            ? `${((task.completedAt - task.startedAt) / 1000).toFixed(1)}s`
            : `running for ${((Date.now() - task.startedAt) / 1000).toFixed(0)}s`,
          ...(task.status !== "running"
            ? { result: unwrapResult(task.result), isError: task.isError || false }
            : {}),
        });
      }

      return ok({ error: "Specify task_id to check a task, or list: true to see all tasks." });
    },
  };
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
