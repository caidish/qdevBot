import { describe, it, expect } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";
import { createTodoWriteTool } from "../../src/planning/tool-todo-write.js";

describe("todo_write tool", () => {
  it("returns TodoWriteResult JSON in tool result content", async () => {
    const manager = new TodoManager();
    const tool = createTodoWriteTool(manager);
    const result = await tool.execute("call-1", {
      todos: [
        { content: "A", status: "pending" },
        { content: "B", status: "pending" },
      ],
    });
    const text = (result.content[0] as { type: "text"; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.before).toEqual([]);
    expect(parsed.after).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(parsed.change.added).toHaveLength(2);
    expect(parsed.change.updated).toEqual([]);
    expect(parsed.change.removed).toEqual([]);
    expect(parsed.noop).toBe(false);
  });

  it("marks noop=true when nothing changes", async () => {
    const manager = new TodoManager();
    const tool = createTodoWriteTool(manager);
    await tool.execute("call-1", { todos: [{ content: "A", status: "pending" }] });
    const result = await tool.execute("call-2", {
      todos: [{ content: "A", status: "pending" }],
    });
    const text = (result.content[0] as { type: "text"; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.noop).toBe(true);
  });
});
