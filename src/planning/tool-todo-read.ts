/**
 * todo_read tool — wraps a TodoManager.
 * Returns the full current todo list for re-orientation (e.g., after compaction).
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { TodoManager } from "./manager.js";

export function createTodoReadTool(manager: TodoManager): ToolDefinition {
  const params = Type.Object({});

  return {
    name: "todo_read",
    label: "Read Todos",
    description:
      "Retrieve the current todo list for this session. Use after compaction or after a subagent call to re-orient.",
    parameters: params,
    async execute(
      _toolCallId: string,
      _p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      return ok({ todos: manager.getAll() });
    },
  } as ToolDefinition;
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
