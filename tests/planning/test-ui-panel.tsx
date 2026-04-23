import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { TodoPanel } from "../../src/planning/ui-panel.js";

describe("TodoPanel", () => {
  it("renders nothing when todos is empty", () => {
    const { lastFrame } = render(<TodoPanel todos={[]} collapsed={false} />);
    expect(lastFrame() ?? "").toBe("");
  });

  it("renders nothing when only cancelled todos exist", () => {
    const { lastFrame } = render(
      <TodoPanel todos={[{ content: "X", status: "cancelled" }]} collapsed={false} />,
    );
    expect(lastFrame() ?? "").toBe("");
  });

  it("renders full list when expanded", () => {
    const { lastFrame } = render(
      <TodoPanel
        todos={[
          { content: "Task A", status: "completed" },
          { content: "Task B", status: "in_progress" },
          { content: "Task C", status: "pending" },
        ]}
        collapsed={false}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("todos (3)");
    expect(out).toContain("Task A");
    expect(out).toContain("Task B");
    expect(out).toContain("Task C");
    expect(out).toContain("✓");
    expect(out).toContain("⏵");
    expect(out).toContain("○");
  });

  it("renders single-line summary when collapsed", () => {
    const { lastFrame } = render(
      <TodoPanel
        todos={[
          { content: "A", status: "completed" },
          { content: "B", status: "in_progress" },
          { content: "C", status: "pending" },
          { content: "D", status: "pending" },
        ]}
        collapsed={true}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("todos:");
    expect(out).toContain("✓ 1");
    expect(out).toContain("⏵ 1");
    expect(out).toContain("○ 2");
    expect(out).toContain("ctrl+\\");
    expect(out).not.toContain("Task");
  });

  it("excludes cancelled items from the count and the list", () => {
    const { lastFrame } = render(
      <TodoPanel
        todos={[
          { content: "A", status: "pending" },
          { content: "X", status: "cancelled" },
        ]}
        collapsed={false}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("todos (1)");
    expect(out).not.toContain("X");
  });
});
