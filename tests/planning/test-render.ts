import { describe, it, expect } from "vitest";
import {
  statusIcon,
  statusColor,
  formatTodoLine,
  diffSummary,
  formatPlanRelativePath,
} from "../../src/planning/render.js";
import type { Todo, TodoChange } from "../../src/planning/types.js";

describe("statusIcon", () => {
  it("maps each status to its icon", () => {
    expect(statusIcon("completed")).toBe("✓");
    expect(statusIcon("in_progress")).toBe("⏵");
    expect(statusIcon("pending")).toBe("○");
    expect(statusIcon("cancelled")).toBe("✗");
  });
});

describe("statusColor", () => {
  it("maps each status to its color", () => {
    expect(statusColor("completed")).toBe("green");
    expect(statusColor("in_progress")).toBe("cyan");
    expect(statusColor("pending")).toBe("white");
    expect(statusColor("cancelled")).toBe("red");
  });
});

describe("formatTodoLine", () => {
  it("returns icon, color, text, and styling flags for a pending todo", () => {
    const todo: Todo = { content: "Run sweep", status: "pending" };
    const line = formatTodoLine(todo);
    expect(line.icon).toBe("○");
    expect(line.color).toBe("white");
    expect(line.text).toBe("Run sweep");
    expect(line.strikethrough).toBe(false);
    expect(line.bold).toBe(false);
    expect(line.dim).toBe(false);
  });

  it("strikes through completed todos", () => {
    const todo: Todo = { content: "Done", status: "completed" };
    const line = formatTodoLine(todo);
    expect(line.strikethrough).toBe(true);
  });

  it("bolds in_progress todos", () => {
    const todo: Todo = { content: "Running", status: "in_progress" };
    const line = formatTodoLine(todo);
    expect(line.bold).toBe(true);
  });
});

describe("diffSummary", () => {
  it("summarizes a single update", () => {
    const change: TodoChange = {
      added: [],
      updated: [{ prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } }],
      removed: [],
    };
    expect(diffSummary(change)).toBe("1 changed");
  });

  it("summarizes mixed changes with comma separation", () => {
    const change: TodoChange = {
      added: [{ content: "A", status: "pending" }, { content: "B", status: "pending" }],
      updated: [{ prev: { content: "C", status: "pending" }, next: { content: "C", status: "completed" } }],
      removed: [{ content: "D", status: "pending" }],
    };
    expect(diffSummary(change)).toBe("2 added, 1 changed, 1 removed");
  });

  it("returns empty string for empty change", () => {
    const change: TodoChange = { added: [], updated: [], removed: [] };
    expect(diffSummary(change)).toBe("");
  });
});

describe("formatPlanRelativePath", () => {
  it("strips workspaceDir prefix from absolute path", () => {
    expect(formatPlanRelativePath("/Users/me/.qdevbot/workspace/plans/2026-04-22-foo-v1.md", "/Users/me/.qdevbot/workspace")).toBe("plans/2026-04-22-foo-v1.md");
  });

  it("returns the path unchanged when prefix doesn't match", () => {
    expect(formatPlanRelativePath("/elsewhere/file.md", "/workspace")).toBe("/elsewhere/file.md");
  });
});
