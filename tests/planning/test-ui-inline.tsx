import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { TodoInline } from "../../src/planning/ui-inline.js";
import type { ToolExecution } from "../../src/tui/types.js";

function buildTool(resultObj: unknown): ToolExecution {
  return {
    id: "call-1",
    toolName: "todo_write",
    args: {},
    status: "completed",
    result: { content: [{ type: "text", text: JSON.stringify(resultObj) }] },
    startTime: 0,
    endTime: 1,
  };
}

describe("TodoInline", () => {
  it("renders nothing for noop", () => {
    const tool = buildTool({
      before: [],
      after: [],
      change: { added: [], updated: [], removed: [] },
      noop: true,
    });
    const { lastFrame } = render(<TodoInline tool={tool} />);
    expect(lastFrame() ?? "").toBe("");
  });

  it("renders one line per added todo with (new) suffix", () => {
    const tool = buildTool({
      before: [],
      after: [{ content: "A", status: "pending" }],
      change: {
        added: [{ content: "A", status: "pending" }],
        updated: [],
        removed: [],
      },
      noop: false,
    });
    const out = render(<TodoInline tool={tool} />).lastFrame() ?? "";
    expect(out).toContain("A");
    expect(out).toContain("(new)");
    expect(out).toContain("○");
  });

  it("renders updated todos with (was X) suffix", () => {
    const tool = buildTool({
      before: [{ content: "A", status: "pending" }],
      after: [{ content: "A", status: "in_progress" }],
      change: {
        added: [],
        updated: [{ prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } }],
        removed: [],
      },
      noop: false,
    });
    const out = render(<TodoInline tool={tool} />).lastFrame() ?? "";
    expect(out).toContain("(was pending)");
    expect(out).toContain("⏵");
  });

  it("renders nothing when result has no parseable content", () => {
    const tool: ToolExecution = {
      id: "call-1",
      toolName: "todo_write",
      args: {},
      status: "completed",
      result: { content: [{ type: "text", text: "not json" }] },
      startTime: 0,
      endTime: 1,
    };
    const out = render(<TodoInline tool={tool} />).lastFrame() ?? "";
    expect(out).toBe("");
  });
});
