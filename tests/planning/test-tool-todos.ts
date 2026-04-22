import { describe, expect, it } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";
import { createTodoWriteTool, createTodoReadTool } from "../../src/planning/index.js";

function parseResult(r: any): any {
  return JSON.parse(r.content[0].text);
}

describe("todo_write tool", () => {
  it("creates todos and returns the full list", async () => {
    const m = new TodoManager();
    const tool = createTodoWriteTool(m);
    const res = await tool.execute("call-1", {
      todos: [
        { content: "task A", status: "pending" },
        { content: "task B", status: "in_progress" },
      ],
    });
    const out = parseResult(res);
    expect(out.todos).toHaveLength(2);
    expect(m.getAll()).toHaveLength(2);
  });

  it("removes a todo when status is cancelled", async () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    const tool = createTodoWriteTool(m);
    await tool.execute("call-2", {
      todos: [{ content: "a", status: "cancelled" }],
    });
    expect(m.getAll()).toHaveLength(0);
  });
});

describe("todo_read tool", () => {
  it("returns the current todo list", async () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const tool = createTodoReadTool(m);
    const res = await tool.execute("call-3", {});
    const out = parseResult(res);
    expect(out.todos).toEqual([{ content: "x", status: "pending" }]);
  });
});
