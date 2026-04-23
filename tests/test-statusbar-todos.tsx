import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { StatusBar } from "../src/tui/components/StatusBar.js";

describe("StatusBar — todos breakdown", () => {
  it("does not render the todos slot when list is empty", () => {
    const out = render(<StatusBar phase="ready" todos={[]} />).lastFrame() ?? "";
    expect(out).not.toContain("✓");
    expect(out).not.toContain("⏵");
    expect(out).not.toContain("○");
  });

  it("renders status counts when todos exist", () => {
    const todos = [
      { content: "A", status: "completed" },
      { content: "B", status: "completed" },
      { content: "C", status: "in_progress" },
      { content: "D", status: "pending" },
      { content: "E", status: "pending" },
      { content: "F", status: "pending" },
    ];
    const out = render(<StatusBar phase="ready" todos={todos} />).lastFrame() ?? "";
    expect(out).toContain("✓ 2");
    expect(out).toContain("⏵ 1");
    expect(out).toContain("○ 3");
  });

  it("excludes cancelled todos from the breakdown", () => {
    const todos = [
      { content: "A", status: "pending" },
      { content: "X", status: "cancelled" },
    ];
    const out = render(<StatusBar phase="ready" todos={todos} />).lastFrame() ?? "";
    expect(out).toContain("○ 1");
    expect(out).not.toContain("✗");
  });
});
