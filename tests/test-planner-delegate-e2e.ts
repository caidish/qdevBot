/**
 * Structural integration tests for the planner subagent wiring.
 *
 * Verifies:
 *   1. planner role config lists the plan tool
 *   2. createSubagentTools registers plan + submit_result + instrmcp for planner
 *   3. the registered plan tool actually writes to {workspaceDir}/plans/
 *   4. scout/worker/analyst do NOT receive the plan tool
 *
 * No LLM round-trip — that is covered by manual_test.md.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { KNOWN_DEFAULT_ROLES } from "../src/subagent/role-registry.js";
const DEFAULT_ROLES = KNOWN_DEFAULT_ROLES;
import { createSubagentTools, type ToolFactoryDeps } from "../src/subagent/tool-factory.js";
import { MemoryManager } from "../src/memory/index.js";
import { resolveToolsConfig } from "../src/config.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";

describe("planner subagent toolset wiring", () => {
  let workspaceDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-planner-e2e-"));
    memoryManager = new MemoryManager(join(workspaceDir, "memory"));
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function makeDeps(): ToolFactoryDeps {
    return {
      cwd: workspaceDir,
      parentAdapter: null,
      memoryManager,
      indexer: null,
      resultCallback: () => {},
      workspaceDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    };
  }

  it("planner role config includes plan tool", () => {
    expect(DEFAULT_ROLES.planner.customTools).toContain("plan");
  });

  it("createSubagentTools registers the plan tool for planner role", async () => {
    const { customTools } = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps());
    const names = customTools.map((t) => t.name);
    expect(names).toContain("plan");
    expect(names).toContain("submit_result");
    expect(names).toContain("instrmcp");
  });

  it("plan tool registered for planner writes to workspaceDir/plans/", async () => {
    const { customTools } = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps());
    const planTool = customTools.find((t) => t.name === "plan")!;
    await planTool.execute(
      "call-1",
      {
        plan_name: "test plan",
        version: "v1",
        content: "## Objective\nx",
      },
      undefined,
      undefined,
      undefined as any,
    );
    const files = readdirSync(join(workspaceDir, "plans"));
    expect(files.some((f) => f.includes("test-plan-v1.md"))).toBe(true);
  });

  it("scout/worker/analyst do NOT get the plan tool", async () => {
    for (const role of ["scout", "worker", "analyst"] as const) {
      const { customTools } = await createSubagentTools(DEFAULT_ROLES[role], makeDeps());
      const names = customTools.map((t) => t.name);
      expect(names).not.toContain("plan");
    }
  });
});
