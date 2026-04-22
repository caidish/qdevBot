import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { PlanInline } from "../../src/planning/ui-plan-inline.js";
import type { ToolExecution } from "../../src/tui/types.js";

function buildTool(resultObj: unknown): ToolExecution {
  return {
    id: "call-1",
    toolName: "plan",
    args: {},
    status: "completed",
    result: { content: [{ type: "text", text: JSON.stringify(resultObj) }] },
    startTime: 0,
    endTime: 1,
  };
}

describe("PlanInline", () => {
  it("renders success line for a written plan", () => {
    const tool = buildTool({
      filepath: "/ws/plans/2026-04-22-foo-v1.md",
      plan_name: "foo",
      version: "v1",
    });
    const out = render(<PlanInline tool={tool} workspaceDir="/ws" />).lastFrame() ?? "";
    expect(out).toContain("📋");
    expect(out).toContain("Plan written");
    expect(out).toContain("plans/2026-04-22-foo-v1.md");
  });

  it("renders error line for plan_exists", () => {
    const tool = buildTool({
      error: "plan_exists",
      filepath: "/ws/plans/2026-04-22-foo-v1.md",
      message: "...",
    });
    const out = render(<PlanInline tool={tool} workspaceDir="/ws" />).lastFrame() ?? "";
    expect(out).toContain("⚠");
    expect(out).toContain("Plan exists");
    expect(out).toContain("(bump version)");
  });

  it("renders nothing for unrecognized result", () => {
    const tool = buildTool({ unrelated: true });
    const out = render(<PlanInline tool={tool} workspaceDir="/ws" />).lastFrame() ?? "";
    expect(out).toBe("");
  });
});
