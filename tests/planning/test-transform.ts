import { describe, expect, it } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";
import { createPendingTodosTransform } from "../../src/planning/transform.js";

describe("pending-todos transform", () => {
  function userMsg(text: string): any {
    return { role: "user", content: text };
  }
  function toolResultMsg(): any {
    return { role: "tool", content: "result" };
  }

  it("returns messages unchanged when no active todos", () => {
    const m = new TodoManager();
    const transform = createPendingTodosTransform(m);
    const msgs = [userMsg("hi")];
    const out = transform(msgs);
    expect(out).toEqual(msgs);
  });

  it("injects reminder block when pending todos exist", () => {
    const m = new TodoManager();
    m.upsert([{ content: "task A", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    const out = transform([userMsg("hi")]);
    const text = (out[0] as any).content as string;
    expect(text).toContain("<pending-todos>");
    expect(text).toContain("- [pending] task A");
    expect(text).toContain("hi");
  });

  it("dedups: second call with unchanged set does not re-inject", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    transform([userMsg("first")]);
    const out = transform([userMsg("second")]);
    expect((out[0] as any).content).toBe("second");
  });

  it("re-injects when active set changes", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    transform([userMsg("first")]);
    m.upsert([{ content: "y", status: "pending" }]);
    const out = transform([userMsg("second")]);
    expect((out[0] as any).content).toContain("<pending-todos>");
    expect((out[0] as any).content).toContain("- [pending] y");
  });

  it("skips injection when last message is not a user message", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    const msgs = [userMsg("hi"), toolResultMsg()];
    const out = transform(msgs);
    expect(out).toEqual(msgs);
  });

  it("returns messages unchanged when config.enabled is false, even with active todos", () => {
    const m = new TodoManager();
    m.upsert([{ content: "task A", status: "pending" }]);
    const transform = createPendingTodosTransform(m, { enabled: false });
    const msgs = [userMsg("hi")];
    const out = transform(msgs);
    expect(out).toEqual(msgs);
  });
});
