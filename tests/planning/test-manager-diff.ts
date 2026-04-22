import { describe, it, expect } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";

describe("TodoManager.upsertWithDiff", () => {
  it("classifies first-time inserts as added", () => {
    const m = new TodoManager();
    const result = m.upsertWithDiff([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(result.before).toEqual([]);
    expect(result.after).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(result.change.added).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(result.change.updated).toEqual([]);
    expect(result.change.removed).toEqual([]);
    expect(result.noop).toBe(false);
  });

  it("classifies status changes as updated with prev/next", () => {
    const m = new TodoManager();
    m.upsertWithDiff([{ content: "A", status: "pending" }]);
    const result = m.upsertWithDiff([{ content: "A", status: "in_progress" }]);
    expect(result.before).toEqual([{ content: "A", status: "pending" }]);
    expect(result.after).toEqual([{ content: "A", status: "in_progress" }]);
    expect(result.change.updated).toEqual([
      { prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } },
    ]);
    expect(result.change.added).toEqual([]);
    expect(result.change.removed).toEqual([]);
    expect(result.noop).toBe(false);
  });

  it("classifies cancelled status as removed", () => {
    const m = new TodoManager();
    m.upsertWithDiff([{ content: "A", status: "pending" }]);
    const result = m.upsertWithDiff([{ content: "A", status: "cancelled" }]);
    expect(result.after).toEqual([]);
    expect(result.change.removed).toEqual([{ content: "A", status: "pending" }]);
    expect(result.change.added).toEqual([]);
    expect(result.change.updated).toEqual([]);
  });

  it("returns noop=true when nothing changes", () => {
    const m = new TodoManager();
    m.upsertWithDiff([{ content: "A", status: "pending" }]);
    const result = m.upsertWithDiff([{ content: "A", status: "pending" }]);
    expect(result.noop).toBe(true);
    expect(result.change.added).toEqual([]);
    expect(result.change.updated).toEqual([]);
    expect(result.change.removed).toEqual([]);
  });

  it("upsert (legacy) still returns the full list", () => {
    const m = new TodoManager();
    const result = m.upsert([{ content: "A", status: "pending" }]);
    expect(result).toEqual([{ content: "A", status: "pending" }]);
  });
});
