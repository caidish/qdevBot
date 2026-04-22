import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createPlanTool } from "../../src/planning/tool-plan.js";

function parseResult(r: any): any {
  return JSON.parse(r.content[0].text);
}

describe("plan tool", () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-plan-test-"));
  });
  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("writes a plan file with correct path and content", async () => {
    const tool = createPlanTool(workspaceDir);
    const res = await tool.execute("call-1", {
      plan_name: "Charge Stability Sweep",
      version: "v1",
      content: "## Objective\nMeasure charge stability\n\n## Implementation Plan\n- [ ] Step A",
    });
    const out = parseResult(res);
    expect(out.filepath).toContain("plans/");
    expect(out.filepath).toMatch(/\d{4}-\d{2}-\d{2}-charge-stability-sweep-v1\.md$/);
    expect(existsSync(out.filepath)).toBe(true);
    expect(readFileSync(out.filepath, "utf-8")).toContain("Measure charge stability");
  });

  it("creates plans directory on demand", async () => {
    const tool = createPlanTool(workspaceDir);
    expect(existsSync(join(workspaceDir, "plans"))).toBe(false);
    await tool.execute("call-2", {
      plan_name: "x",
      version: "v1",
      content: "body",
    });
    expect(existsSync(join(workspaceDir, "plans"))).toBe(true);
  });

  it("refuses to overwrite an existing plan file", async () => {
    const tool = createPlanTool(workspaceDir);
    await tool.execute("call-3", { plan_name: "same", version: "v1", content: "first" });
    const res2 = await tool.execute("call-4", {
      plan_name: "same",
      version: "v1",
      content: "second",
    });
    const out = parseResult(res2);
    expect(out.error).toBe("plan_exists");
  });

  it("slugifies plan_name (lowercase, hyphens, strip non-alphanumeric)", async () => {
    const tool = createPlanTool(workspaceDir);
    const res = await tool.execute("call-5", {
      plan_name: "MultiStep _ Char(test)!",
      version: "v2",
      content: "x",
    });
    const out = parseResult(res);
    expect(out.filepath).toMatch(/multistep-char-test-v2\.md$/);
  });
});
