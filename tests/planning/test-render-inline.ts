import { describe, it, expect } from "vitest";
import { renderTodoInlineLines, renderPlanInlineLine } from "../../src/planning/render.js";
import type { TodoWriteResult } from "../../src/planning/types.js";

describe("renderTodoInlineLines", () => {
  it("returns null for noop result", () => {
    const result: TodoWriteResult = {
      before: [{ content: "A", status: "pending" }],
      after: [{ content: "A", status: "pending" }],
      change: { added: [], updated: [], removed: [] },
      noop: true,
    };
    expect(renderTodoInlineLines(result)).toBeNull();
  });

  it("renders one line per added todo", () => {
    const result: TodoWriteResult = {
      before: [],
      after: [
        { content: "A", status: "pending" },
        { content: "B", status: "pending" },
      ],
      change: {
        added: [
          { content: "A", status: "pending" },
          { content: "B", status: "pending" },
        ],
        updated: [],
        removed: [],
      },
      noop: false,
    };
    const lines = renderTodoInlineLines(result);
    expect(lines).toHaveLength(2);
    expect(lines![0]).toMatchObject({ icon: "○", text: "A", suffix: "(new)" });
    expect(lines![1]).toMatchObject({ icon: "○", text: "B", suffix: "(new)" });
  });

  it("renders one line per updated todo with (was X) suffix", () => {
    const result: TodoWriteResult = {
      before: [{ content: "A", status: "pending" }],
      after: [{ content: "A", status: "in_progress" }],
      change: {
        added: [],
        updated: [{ prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } }],
        removed: [],
      },
      noop: false,
    };
    const lines = renderTodoInlineLines(result);
    expect(lines).toHaveLength(1);
    expect(lines![0]).toMatchObject({ icon: "⏵", text: "A", suffix: "(was pending)" });
  });

  it("renders removed todos with (removed) suffix using prior icon", () => {
    const result: TodoWriteResult = {
      before: [{ content: "A", status: "in_progress" }],
      after: [],
      change: {
        added: [],
        updated: [],
        removed: [{ content: "A", status: "in_progress" }],
      },
      noop: false,
    };
    const lines = renderTodoInlineLines(result);
    expect(lines).toHaveLength(1);
    expect(lines![0]).toMatchObject({ icon: "⏵", text: "A", suffix: "(removed)", color: "red", strikethrough: true });
  });
});

describe("renderPlanInlineLine", () => {
  it("renders success line with relative path", () => {
    const result = { filepath: "/ws/plans/2026-04-22-foo-v1.md", plan_name: "foo", version: "v1" };
    const line = renderPlanInlineLine(result, "/ws");
    expect(line).toEqual({
      kind: "success",
      icon: "📋",
      text: "Plan written: plans/2026-04-22-foo-v1.md",
    });
  });

  it("renders error line for plan_exists", () => {
    const result = { error: "plan_exists", filepath: "/ws/plans/2026-04-22-foo-v1.md", message: "..." };
    const line = renderPlanInlineLine(result, "/ws");
    expect(line).toEqual({
      kind: "error",
      icon: "⚠",
      text: "Plan exists: plans/2026-04-22-foo-v1.md (bump version)",
    });
  });

  it("returns null for unrecognized result shape", () => {
    expect(renderPlanInlineLine({}, "/ws")).toBeNull();
  });
});
