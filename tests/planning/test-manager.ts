import { describe, expect, it } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";

describe("TodoManager", () => {
  it("upserts new todos by content key", () => {
    const m = new TodoManager();
    const out = m.upsert([{ content: "a", status: "pending" }]);
    expect(out).toEqual([{ content: "a", status: "pending" }]);
    expect(m.getAll()).toHaveLength(1);
  });

  it("updates status of existing todo by content match", () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    m.upsert([{ content: "a", status: "in_progress" }]);
    expect(m.getAll()).toEqual([{ content: "a", status: "in_progress" }]);
  });

  it("removes todos with status cancelled", () => {
    const m = new TodoManager();
    m.upsert([
      { content: "a", status: "pending" },
      { content: "b", status: "pending" },
    ]);
    m.upsert([{ content: "a", status: "cancelled" }]);
    expect(m.getAll()).toEqual([{ content: "b", status: "pending" }]);
  });

  it("getActive returns pending + in_progress only", () => {
    const m = new TodoManager();
    m.upsert([
      { content: "a", status: "pending" },
      { content: "b", status: "in_progress" },
      { content: "c", status: "completed" },
    ]);
    const active = m.getActive();
    expect(active.map((t) => t.content).sort()).toEqual(["a", "b"]);
  });

  it("hash is stable for the same active set", () => {
    const m = new TodoManager();
    m.upsert([
      { content: "a", status: "pending" },
      { content: "b", status: "in_progress" },
    ]);
    const h1 = m.getActiveHash();
    m.upsert([{ content: "a", status: "pending" }]); // no-op
    expect(m.getActiveHash()).toBe(h1);
  });

  it("hash changes when active set changes", () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    const h1 = m.getActiveHash();
    m.upsert([{ content: "a", status: "completed" }]);
    expect(m.getActiveHash()).not.toBe(h1);
  });

  it("subscribe receives updates and unsubscribe stops them", () => {
    const m = new TodoManager();
    const events: number[] = [];
    const unsub = m.subscribe((todos) => events.push(todos.length));
    m.upsert([{ content: "a", status: "pending" }]);
    m.upsert([{ content: "b", status: "pending" }]);
    unsub();
    m.upsert([{ content: "c", status: "pending" }]);
    expect(events).toEqual([1, 2]);
  });

  it("tracks the last injected hash", () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    const h = m.getActiveHash();
    m.markInjected(h);
    expect(m.lastInjectedHash).toBe(h);
  });

  it("replaceAll resets lastInjectedHash to null", () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    m.markInjected(m.getActiveHash());
    m.replaceAll([{ content: "b", status: "pending" }]);
    expect(m.lastInjectedHash).toBeNull();
  });
});
