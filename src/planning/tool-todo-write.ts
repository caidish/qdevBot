/**
 * todo_write tool — wraps a TodoManager.
 * Inserts, updates, or removes items in the session todo list.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { TodoManager } from "./manager.js";

const TodoStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("cancelled"),
]);

export function createTodoWriteTool(manager: TodoManager): ToolDefinition {
  const params = Type.Object({
    todos: Type.Array(
      Type.Object({
        content: Type.String({
          description:
            "Task description. Acts as a unique key — re-using the same content updates the existing entry.",
        }),
        status: TodoStatusSchema,
      }),
      {
        description:
          "List of todo items to insert or update. Use status='cancelled' to remove an entry. " +
          "Only changed items need to be sent — unchanged items persist across calls.",
      },
    ),
  });

  return {
    name: "todo_write",
    label: "Write Todos",
    description:
      "Create, update, or remove items in the session todo list. " +
      "Use this VERY frequently to track multi-step work. Mark todos in_progress when starting and completed when done. " +
      "Pending todos trigger an automatic reminder at the start of subsequent turns until they are completed or cancelled.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const updated = manager.upsert(p.todos);
      return ok({ todos: updated });
    },
  } as ToolDefinition;
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
