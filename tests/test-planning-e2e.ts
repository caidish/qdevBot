/**
 * E2E tests for the planning system.
 * Covers full lifecycle, sandbox enforcement, tool integration, and events.
 * Corresponds to manual_test.md PLAN-T1 through PLAN-T10.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, cpSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { PlanManager } from "../src/planning/index.js";
import {
  wrapWriteForPlanMode,
  wrapEditForPlanMode,
  wrapBashForPlanMode,
} from "../src/planning/sandbox.js";
import { createBaseToolsOverride, createCustomTools } from "../src/tools/index.js";
import { createInstrMCPProxyTool, isReadOnlyTool } from "../src/tools/instrmcp.js";
import { MemoryManager } from "../src/memory/index.js";
import type { PlanEvent } from "../src/planning/types.js";
import { formatModelText, type ModelInfo } from "../src/tui/commands.js";
import { splitOldConfig, composeConfig, type QdevBotConfig } from "../src/config.js";
import type { ToolAnnotations } from "../src/mcp/types.js";
import type { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORKSPACE_DIR = resolve(__dirname, "..", "workspace");

/** Minimal mock AgentTool that always succeeds. */
function mockTool(name: string): any {
  return {
    name,
    label: name,
    description: `Mock ${name}`,
    parameters: {},
    execute: async (_id: string, params: any) => ({
      content: [{ type: "text", text: JSON.stringify({ ok: true, params }) }],
      details: {},
    }),
  };
}

/** Parse JSON from tool result content. */
function parseResult(result: any): any {
  return JSON.parse(result.content[0].text);
}

// TODO: remove in Task 11 — old enter_plan_mode/exit_plan_mode tools deleted in Task 5.
describe.skip("PLAN-T1: Full plan mode lifecycle via tools", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t1-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("complete lifecycle: enter → verify file → exit → verify status", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const enterTool = tools.find((t) => t.name === "enter_plan_mode")!;
    const exitTool = tools.find((t) => t.name === "exit_plan_mode")!;

    // Step 3: Call enter_plan_mode
    const enterResult = await enterTool.execute(
      "tc1",
      { task: "Characterize QPC1 pinch-off voltage", reason: "Multi-step measurement" },
      undefined, undefined, undefined as any,
    );
    const enterData = parseResult(enterResult);
    expect(enterData.status).toBe("plan_mode_active");
    expect(enterData.plan_id).toMatch(/^plan-/);
    expect(enterData.instructions).toContain("plan mode");
    expect(enterData.task).toBe("Characterize QPC1 pinch-off voltage");

    // Step 4: Verify plan file on disk
    const planFile = enterData.plan_file;
    expect(existsSync(planFile)).toBe(true);
    const fileContent = readFileSync(planFile, "utf-8");
    expect(fileContent).toContain("Characterize QPC1 pinch-off voltage");
    expect(fileContent).toContain("## Task");
    expect(fileContent).toContain("## Plan");

    // Step 5: Exit plan mode
    const exitResult = await exitTool.execute(
      "tc2",
      { approved: true, summary: "Ready to execute pinch-off characterization" },
      undefined, undefined, undefined as any,
    );
    const exitData = parseResult(exitResult);
    expect(exitData.status).toBe("plan_approved");
    expect(exitData.plan_file).toBe(planFile);

    // Step 6: Verify plan file updated with approved status
    const updatedContent = readFileSync(planFile, "utf-8");
    expect(updatedContent).toContain("approved");

    // Step 7: Verify planManager state
    expect(planManager.inPlanMode).toBe(false);
  });
});

describe("PLAN-T2: Sandbox blocks write outside plans dir", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  const cwd = "/tmp/test-cwd";

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t2-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("write to outside path is blocked with structured error", async () => {
    planManager.enterPlanMode("Test task");
    const wrapped = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);

    const result = await wrapped.execute("tc1", { path: "/tmp/test-cwd/src/file.ts", content: "bad" });
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.message).toContain("/tmp/test-cwd/src/file.ts");
    expect(data.message).toContain("plan mode");
    expect(data.hint).toContain("exit_plan_mode");
  });
});

describe("PLAN-T3: Sandbox allows write inside plans dir", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  const cwd = "/tmp/test-cwd";

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t3-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("write to plan file succeeds during plan mode", async () => {
    const plan = planManager.enterPlanMode("Test task");
    const wrapped = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);

    const result = await wrapped.execute("tc1", { path: plan.filePath, content: "updated plan" });
    const data = parseResult(result);

    expect(data.ok).toBe(true);
    expect(data.params.path).toBe(plan.filePath);
  });
});

describe("PLAN-T4: Sandbox blocks bash during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t4-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("bash is fully blocked with helpful error", async () => {
    planManager.enterPlanMode("Test task");
    const wrapped = wrapBashForPlanMode(mockTool("bash"), planManager);

    const result = await wrapped.execute("tc1", { command: "echo hello" });
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.message).toContain("Bash is not available during plan mode");
    expect(data.message).toContain("read tool");
    expect(data.message).toContain("instrmcp");
  });
});

describe("PLAN-T5: Sandbox releases after exitPlanMode", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  const cwd = "/tmp/test-cwd";

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t5-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("all restrictions lifted after exit", async () => {
    const wrappedWrite = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);
    const wrappedBash = wrapBashForPlanMode(mockTool("bash"), planManager);

    // Enter plan mode
    planManager.enterPlanMode("Test task");

    // Step 2: Blocked during plan mode
    let r = await wrappedWrite.execute("tc1", { path: "/tmp/outside.txt", content: "x" });
    expect(parseResult(r).error).toBe("plan_mode_restricted");

    // Step 3: Exit plan mode
    planManager.exitPlanMode(true);

    // Step 4: Write now succeeds
    r = await wrappedWrite.execute("tc2", { path: "/tmp/outside.txt", content: "x" });
    expect(parseResult(r).ok).toBe(true);

    // Step 5: Bash now succeeds
    r = await wrappedBash.execute("tc3", { command: "echo hi" });
    expect(parseResult(r).ok).toBe(true);
  });
});

// TODO: remove in Task 11 — old enter_plan_mode/exit_plan_mode tools deleted in Task 5.
describe.skip("PLAN-T6: Double enter returns already_in_plan_mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t6-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("second enter is idempotent with clear status", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const enterTool = tools.find((t) => t.name === "enter_plan_mode")!;

    // First call succeeds
    const r1 = await enterTool.execute("tc1", { task: "First task" }, undefined, undefined, undefined as any);
    const d1 = parseResult(r1);
    expect(d1.status).toBe("plan_mode_active");

    // Second call returns already_in_plan_mode
    const r2 = await enterTool.execute("tc2", { task: "Second task" }, undefined, undefined, undefined as any);
    const d2 = parseResult(r2);
    expect(d2.status).toBe("already_in_plan_mode");
    expect(d2.plan_id).toBe(d1.plan_id); // Same plan, not overwritten
  });
});

// TODO: remove in Task 11 — old enter_plan_mode/exit_plan_mode tools deleted in Task 5.
describe.skip("PLAN-T7: Exit when not in plan mode returns error", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t7-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("exit without enter returns not_in_plan_mode", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const exitTool = tools.find((t) => t.name === "exit_plan_mode")!;

    const result = await exitTool.execute("tc1", {}, undefined, undefined, undefined as any);
    const data = parseResult(result);
    expect(data.status).toBe("not_in_plan_mode");
    expect(data.message).toContain("enter_plan_mode");
  });
});

describe("PLAN-T8: Edit tool sandbox (inside vs outside plans dir)", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  const cwd = "/tmp/test-cwd";

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t8-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("edit blocked outside, allowed inside plans dir", async () => {
    const plan = planManager.enterPlanMode("Test task");
    const wrapped = wrapEditForPlanMode(mockTool("edit"), planManager, cwd);

    // Outside: blocked
    let r = await wrapped.execute("tc1", { path: "/src/main.ts", oldText: "a", newText: "b" });
    expect(parseResult(r).error).toBe("plan_mode_restricted");

    // Inside: allowed
    r = await wrapped.execute("tc2", { path: plan.filePath, oldText: "a", newText: "b" });
    expect(parseResult(r).ok).toBe(true);
  });
});

describe("PLAN-T9: PlanManager events fire correctly", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t9-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("emits entered, updated, exited events in order", () => {
    const events: PlanEvent[] = [];
    planManager.subscribe((e) => events.push(e));

    // Enter
    planManager.enterPlanMode("Task");
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("plan_mode_entered");
    expect(events[0].planId).toMatch(/^plan-/);

    // Update
    planManager.writePlanContent("# Updated plan");
    expect(events).toHaveLength(2);
    expect(events[1].type).toBe("plan_updated");

    // Exit
    planManager.exitPlanMode(true);
    expect(events).toHaveLength(3);
    expect(events[2].type).toBe("plan_mode_exited");

    // All timestamps present and ascending
    for (let i = 1; i < events.length; i++) {
      expect(events[i].timestamp).toBeGreaterThanOrEqual(events[i - 1].timestamp);
    }
  });
});

describe("PLAN-T10: Plan file content readable after lifecycle", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-e2e-t10-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("plan file survives full lifecycle and is human-readable", () => {
    // Step 1: Enter
    const plan = planManager.enterPlanMode("Characterize QPC1 pinch-off");
    expect(existsSync(plan.filePath)).toBe(true);

    // Step 2: Write custom content
    const customContent = [
      "# QPC1 Pinch-off Characterization",
      "",
      "## Task",
      "Characterize QPC1 pinch-off",
      "",
      "## Plan",
      "1. Read current gate voltages",
      "2. Set up 1D sweep on Vg1 from 0V to -2V",
      "3. Monitor current through QPC1",
      "4. Identify pinch-off voltage",
      "",
      "## Safety",
      "- Max voltage: -2.5V",
      "- Step size: 10mV",
    ].join("\n");
    planManager.writePlanContent(customContent);

    // Step 3: Read back
    const readBack = planManager.readPlanFile();
    expect(readBack).toBe(customContent);

    // Step 4: Exit
    planManager.exitPlanMode(true);

    // Step 5: File still on disk with approved marker
    expect(existsSync(plan.filePath)).toBe(true);
    const finalContent = readFileSync(plan.filePath, "utf-8");
    expect(finalContent).toContain("approved");
    // Custom content still present (below the status line)
    expect(finalContent).toContain("QPC1 Pinch-off Characterization");
  });
});

// ─── PLAN-MCP: instrMCP behavior during plan mode ───────────────────────
// Read-only ops (status, search, describe, resources, param_config) are allowed.
// Mutating ops (call, param_hide, param_show) are blocked with plan_mode_restricted.

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-T1: instrMCP read-only ops work during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-mcp-t1-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("instrmcp status is allowed (not plan_mode_restricted)", async () => {
    planManager.enterPlanMode("Test instrMCP access");
    expect(planManager.inPlanMode).toBe(true);

    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute("tc1", { status: true }, undefined, undefined, undefined as any);
    const data = parseResult(result);

    // Null adapter returns "not configured", NOT plan_mode_restricted
    expect(data.error).toContain("not configured");
    expect(data.error).not.toContain("plan_mode");
  });

  it("instrmcp search is allowed during plan mode", async () => {
    planManager.enterPlanMode("Test instrMCP search");

    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute("tc1", { search: "sweep" }, undefined, undefined, undefined as any);
    const data = parseResult(result);

    expect(data.error).toContain("not configured");
    expect(data).not.toHaveProperty("hint");
  });

  it("instrmcp param_config is allowed during plan mode", async () => {
    planManager.enterPlanMode("Test param config access");

    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute("tc1", { param_config: true }, undefined, undefined, undefined as any);
    const data = parseResult(result);

    expect(data.error).toContain("not configured");
    expect(data.error).not.toContain("plan_mode");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-T2: instrMCP call blocked during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-mcp-t2-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("instrmcp call returns plan_mode_restricted (no adapter, can't verify annotations)", async () => {
    planManager.enterPlanMode("Test instrMCP call block");

    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc1",
      { tool: "qcodes_set_parameter", args: { name: "dac_ch1", value: 0.5 } },
      undefined, undefined, undefined as any,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.tool).toBe("qcodes_set_parameter");
    expect(data.message).toContain("not configured");
    expect(data.message).toContain("annotations");
    expect(data.hint).toContain("exit_plan_mode");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-T3: instrMCP param_hide/param_show blocked during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-mcp-t3-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("instrmcp param_hide returns plan_mode_restricted", async () => {
    planManager.enterPlanMode("Test param_hide block");

    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc1",
      { param_hide: "MockDAC.*.smc" },
      undefined, undefined, undefined as any,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.operation).toBe("param_hide");
    expect(data.hint).toContain("exit_plan_mode");
  });

  it("instrmcp param_show returns plan_mode_restricted", async () => {
    planManager.enterPlanMode("Test param_show block");

    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc1",
      { param_show: "MockDAC.*.voltage" },
      undefined, undefined, undefined as any,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.operation).toBe("param_show");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-T4: instrMCP restrictions lift after exit plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-mcp-t4-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("call blocked during plan mode (no adapter), allowed after exit", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = tools.find((t) => t.name === "instrmcp")!;

    // Enter plan mode → call blocked (no adapter = can't verify annotations)
    planManager.enterPlanMode("Test release");
    let result = await instrmcp.execute(
      "tc1",
      { tool: "qcodes_list", args: {} },
      undefined, undefined, undefined as any,
    );
    let data = parseResult(result);
    expect(data.error).toBe("plan_mode_restricted");
    expect(data.tool).toBe("qcodes_list");
    expect(data.message).toContain("not configured");

    // Exit plan mode → call goes through (returns "not configured" from null adapter)
    planManager.exitPlanMode(true);
    result = await instrmcp.execute(
      "tc2",
      { tool: "qcodes_list", args: {} },
      undefined, undefined, undefined as any,
    );
    data = parseResult(result);
    expect(data.error).toContain("not configured");
    expect(data.error).not.toContain("plan_mode");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-T5: bash + instrmcp combined plan mode behavior", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-mcp-t5-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("bash fully blocked, instrmcp read-only allowed, instrmcp call blocked", async () => {
    planManager.enterPlanMode("Contrast test");

    // Bash: fully blocked
    const baseTools = createBaseToolsOverride("/tmp", undefined, planManager);
    const bashResult = await baseTools.bash.execute("tc1", { command: "ls" });
    const bashData = parseResult(bashResult);
    expect(bashData.error).toBe("plan_mode_restricted");

    // instrMCP status: allowed (read-only)
    const customTools = createCustomTools(null, memoryManager, undefined, planManager);
    const instrmcp = customTools.find((t) => t.name === "instrmcp")!;
    const statusResult = await instrmcp.execute("tc2", { status: true }, undefined, undefined, undefined as any);
    const statusData = parseResult(statusResult);
    expect(statusData.error).toContain("not configured"); // null adapter, NOT plan_mode_restricted

    // instrMCP call: blocked (no adapter = can't verify annotations)
    const callResult = await instrmcp.execute(
      "tc3",
      { tool: "qcodes_set_parameter", args: {} },
      undefined, undefined, undefined as any,
    );
    const callData = parseResult(callResult);
    expect(callData.error).toBe("plan_mode_restricted");
    expect(callData.tool).toBe("qcodes_set_parameter");
    expect(callData.message).toContain("not configured");
  });
});

// ─── PLAN-MODEL: Model selection tests (Haiku & Sonnet) ─────────────────

describe("PLAN-MODEL-T1: formatModelText with Haiku model", () => {
  it("displays haiku model details correctly", () => {
    const haikuInfo: ModelInfo = {
      currentModel: {
        id: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        provider: "anthropic",
        contextWindow: 200000,
        reasoning: false,
        cost: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
      },
      thinkingLevel: "off",
      availableModels: [
        { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
      ],
    };

    const text = formatModelText(haikuInfo);
    expect(text).toContain("anthropic/claude-haiku-4-5");
    expect(text).toContain("Claude Haiku 4.5");
    expect(text).toContain("off"); // thinking level
    expect(text).toContain("no"); // reasoning: false
    expect(text).toContain("$0.8/M input");
    expect(text).toContain("$4/M output");
    expect(text).toContain("200k");
  });
});

describe("PLAN-MODEL-T2: formatModelText with Sonnet model", () => {
  it("displays sonnet model details correctly", () => {
    const sonnetInfo: ModelInfo = {
      currentModel: {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        provider: "anthropic",
        contextWindow: 200000,
        reasoning: true,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
      thinkingLevel: "high",
      availableModels: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
      ],
    };

    const text = formatModelText(sonnetInfo);
    expect(text).toContain("anthropic/claude-sonnet-4-5");
    expect(text).toContain("Claude Sonnet 4.5");
    expect(text).toContain("high"); // thinking level
    expect(text).toContain("yes"); // reasoning: true
    expect(text).toContain("$3/M input");
    expect(text).toContain("$15/M output");
  });
});

describe("PLAN-MODEL-T3: formatModelText shows both haiku and sonnet", () => {
  it("lists both models with current marker on sonnet", () => {
    const info: ModelInfo = {
      currentModel: {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        provider: "anthropic",
        contextWindow: 200000,
        reasoning: true,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
      thinkingLevel: "medium",
      availableModels: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
        { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
      ],
    };

    const text = formatModelText(info);
    // Both models listed
    expect(text).toContain("claude-sonnet-4-5");
    expect(text).toContain("claude-haiku-4-5");
    // Current marker on sonnet
    expect(text).toContain("anthropic/claude-sonnet-4-5 *(current)*");
    // Haiku does NOT have current marker
    expect(text).not.toContain("haiku-4-5 *(current)*");
  });

  it("lists both models with current marker on haiku", () => {
    const info: ModelInfo = {
      currentModel: {
        id: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        provider: "anthropic",
        contextWindow: 200000,
        reasoning: false,
        cost: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
      },
      thinkingLevel: "off",
      availableModels: [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
        { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
      ],
    };

    const text = formatModelText(info);
    expect(text).toContain("anthropic/claude-haiku-4-5 *(current)*");
    expect(text).not.toContain("sonnet-4-5 *(current)*");
  });
});

// ─── PLAN-SPLIT: Config split preserves instrMCP during plan flow ────────

describe("PLAN-SPLIT-T1: Config split preserves instrMCP connection", () => {
  it("instrMCP url survives split/compose round-trip", () => {
    const fullConfig: QdevBotConfig = {
      models: { providers: {} },
      agent: { defaultModel: "anthropic/claude-sonnet-4-5", workspace: "/tmp", thinkingLevel: "high" },
      mcp: { instrMCP: { url: "http://localhost:8123/mcp" } },
    };

    const { model, instrMcp, genericMcp, setting } = splitOldConfig(fullConfig);
    expect(instrMcp.url).toBe("http://localhost:8123/mcp");

    const reassembled = composeConfig(model, instrMcp, genericMcp, setting);
    expect(reassembled.mcp.instrMCP).toBeDefined();
    expect(reassembled.mcp.instrMCP!.url).toBe("http://localhost:8123/mcp");
  });

  it("instrMCP with headers and paramFilter survives round-trip", () => {
    const fullConfig: QdevBotConfig = {
      models: { providers: {} },
      agent: { defaultModel: "anthropic/claude-haiku-4-5", workspace: "/tmp", thinkingLevel: "off" },
      mcp: {
        instrMCP: {
          url: "http://localhost:8123/mcp",
          headers: { Authorization: "Bearer test-token" },
        },
      },
      paramFilter: { enabled: true, drivers: { MockDAC: { hidden: ["*.smc"] } } },
      disabledTools: ["dangerous_reset"],
    };

    const { model, instrMcp, genericMcp, setting } = splitOldConfig(fullConfig);

    // instrMCP config has connection + param filter + disabled tools
    expect(instrMcp.url).toBe("http://localhost:8123/mcp");
    expect(instrMcp.headers).toEqual({ Authorization: "Bearer test-token" });
    expect(instrMcp.paramFilter).toEqual({ enabled: true, drivers: { MockDAC: { hidden: ["*.smc"] } } });
    expect(instrMcp.disabledTools).toEqual(["dangerous_reset"]);

    // Model config has haiku
    expect(model.defaultModel).toBe("anthropic/claude-haiku-4-5");
    expect(model.thinkingLevel).toBe("off");

    // Round-trip
    const reassembled = composeConfig(model, instrMcp, genericMcp, setting);
    expect(reassembled.mcp.instrMCP!.url).toBe("http://localhost:8123/mcp");
    expect(reassembled.mcp.instrMCP!.headers).toEqual({ Authorization: "Bearer test-token" });
    expect(reassembled.paramFilter).toEqual(fullConfig.paramFilter);
    expect(reassembled.disabledTools).toEqual(["dangerous_reset"]);
    expect(reassembled.agent.defaultModel).toBe("anthropic/claude-haiku-4-5");
  });
});

// ─── Mock Adapter Factory ────────────────────────────────────────────────

/** Create a mock InstrMCPAdapter with configurable annotations and call results. */
function createMockAdapter(
  tools: Array<{ name: string; annotations?: ToolAnnotations }>,
  callResult?: unknown,
): InstrMCPAdapter {
  const annotationsMap = new Map<string, ToolAnnotations>();
  for (const t of tools) {
    if (t.annotations) annotationsMap.set(t.name, t.annotations);
  }
  return {
    getAnnotations: () => annotationsMap,
    call: async (_toolName: string, _args: Record<string, unknown>) =>
      callResult ?? { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
    status: () => ({
      connected: true,
      serverUrl: "http://mock:8123/mcp",
      toolCount: tools.length,
      categories: {},
      cacheAvailable: false,
    }),
    search: () => [],
    describe: async () => null,
    getParamFilter: () => ({ enabled: false, drivers: {} }),
    setParamFilter: () => {},
    listResources: async () => [],
    readResource: async () => "",
  } as unknown as InstrMCPAdapter;
}

// ─── PLAN-MCP-ANN: Annotation-based plan mode restrictions ──────────────

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T1: Read-only tool allowed during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t1-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("qcodes_instrument_info with readOnlyHint succeeds during plan mode", async () => {
    planManager.enterPlanMode("Test read-only access");

    const adapter = createMockAdapter([
      { name: "qcodes_instrument_info", annotations: { readOnlyHint: true } },
    ], { content: [{ type: "text", text: JSON.stringify({ instruments: [{ name: "dac1", type: "MockDAC" }] }) }] });

    const tool = createInstrMCPProxyTool(adapter, planManager);
    const result = await tool.execute(
      "tc1",
      { tool: "qcodes_instrument_info", args: { name: "*" } },
      undefined, undefined,
    );
    const data = parseResult(result);

    // Should succeed, not be blocked
    expect(data).not.toHaveProperty("error", "plan_mode_restricted");
    expect(data.instruments).toBeDefined();
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T2: Destructive tool blocked during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t2-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("notebook_delete_cell with destructiveHint blocked with reasons", async () => {
    planManager.enterPlanMode("Test destructive block");

    const adapter = createMockAdapter([
      { name: "notebook_delete_cell", annotations: { destructiveHint: true } },
    ]);

    const tool = createInstrMCPProxyTool(adapter, planManager);
    const result = await tool.execute(
      "tc1",
      { tool: "notebook_delete_cell", args: { index: 0 } },
      undefined, undefined,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.tool).toBe("notebook_delete_cell");
    expect(data.reasons).toContain("destructiveHint: true");
    expect(data.hint).toContain("describe");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T3: Open-world tool blocked during plan mode", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t3-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("notebook_execute_active_cell with openWorldHint blocked", async () => {
    planManager.enterPlanMode("Test open-world block");

    const adapter = createMockAdapter([
      { name: "notebook_execute_active_cell", annotations: { openWorldHint: true } },
    ]);

    const tool = createInstrMCPProxyTool(adapter, planManager);
    const result = await tool.execute(
      "tc1",
      { tool: "notebook_execute_active_cell", args: {} },
      undefined, undefined,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.tool).toBe("notebook_execute_active_cell");
    expect(data.reasons).toContain("openWorldHint: true");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T4: Tool with no annotations blocked (deny by default)", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t4-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("unknown tool with no annotations blocked", async () => {
    planManager.enterPlanMode("Test unknown tool");

    const adapter = createMockAdapter([
      { name: "custom_unknown_tool" }, // no annotations
    ]);

    const tool = createInstrMCPProxyTool(adapter, planManager);
    const result = await tool.execute(
      "tc1",
      { tool: "custom_unknown_tool", args: {} },
      undefined, undefined,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.tool).toBe("custom_unknown_tool");
    expect(data.reasons).toContain("no annotations (unknown safety)");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T5: Conflicting annotations — destructive wins over readOnly", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t5-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("readOnlyHint + destructiveHint = blocked (destructive wins)", async () => {
    planManager.enterPlanMode("Test conflicting annotations");

    const adapter = createMockAdapter([
      { name: "conflicting_tool", annotations: { readOnlyHint: true, destructiveHint: true } },
    ]);

    const tool = createInstrMCPProxyTool(adapter, planManager);
    const result = await tool.execute(
      "tc1",
      { tool: "conflicting_tool", args: {} },
      undefined, undefined,
    );
    const data = parseResult(result);

    expect(data.error).toBe("plan_mode_restricted");
    expect(data.reasons).toContain("destructiveHint: true");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T6: Mixed calls — read-only allowed, then destructive blocked", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t6-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("read-only succeeds, then destructive blocked in same session", async () => {
    planManager.enterPlanMode("Test mixed calls");

    const adapter = createMockAdapter([
      { name: "qcodes_get_parameter_values", annotations: { readOnlyHint: true } },
      { name: "measureit_kill_sweep", annotations: { destructiveHint: true } },
    ], { content: [{ type: "text", text: JSON.stringify({ values: [0.1, 0.2] }) }] });

    const tool = createInstrMCPProxyTool(adapter, planManager);

    // Read-only call succeeds
    const r1 = await tool.execute(
      "tc1",
      { tool: "qcodes_get_parameter_values", args: { instrument: "dac1" } },
      undefined, undefined,
    );
    const d1 = parseResult(r1);
    expect(d1).not.toHaveProperty("error", "plan_mode_restricted");

    // Destructive call blocked
    const r2 = await tool.execute(
      "tc2",
      { tool: "measureit_kill_sweep", args: {} },
      undefined, undefined,
    );
    const d2 = parseResult(r2);
    expect(d2.error).toBe("plan_mode_restricted");
    expect(d2.tool).toBe("measureit_kill_sweep");
  });
});

// TODO: remove in Task 11 — plan-mode gate removed from instrmcp in Task 10.
describe.skip("PLAN-MCP-ANN-T7: After exitPlanMode, destructive tools allowed", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "plan-ann-t7-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("destructive tool blocked in plan mode, allowed after exit", async () => {
    const adapter = createMockAdapter([
      { name: "notebook_delete_cell", annotations: { destructiveHint: true } },
    ], { content: [{ type: "text", text: JSON.stringify({ deleted: true }) }] });

    const tool = createInstrMCPProxyTool(adapter, planManager);

    // Enter plan mode → blocked
    planManager.enterPlanMode("Test exit release");
    const r1 = await tool.execute(
      "tc1",
      { tool: "notebook_delete_cell", args: { index: 0 } },
      undefined, undefined,
    );
    expect(parseResult(r1).error).toBe("plan_mode_restricted");

    // Exit plan mode → allowed
    planManager.exitPlanMode(true);
    const r2 = await tool.execute(
      "tc2",
      { tool: "notebook_delete_cell", args: { index: 0 } },
      undefined, undefined,
    );
    const d2 = parseResult(r2);
    expect(d2).not.toHaveProperty("error", "plan_mode_restricted");
    expect(d2.deleted).toBe(true);
  });
});

// ─── isReadOnlyTool unit tests ──────────────────────────────────────────

describe("isReadOnlyTool", () => {
  it("returns false for undefined annotations", () => {
    expect(isReadOnlyTool(undefined)).toBe(false);
  });

  it("returns false for empty annotations object", () => {
    expect(isReadOnlyTool({})).toBe(false);
  });

  it("returns true for readOnlyHint: true", () => {
    expect(isReadOnlyTool({ readOnlyHint: true })).toBe(true);
  });

  it("returns false for readOnlyHint: false", () => {
    expect(isReadOnlyTool({ readOnlyHint: false })).toBe(false);
  });

  it("returns false for destructiveHint: true (overrides readOnly)", () => {
    expect(isReadOnlyTool({ readOnlyHint: true, destructiveHint: true })).toBe(false);
  });

  it("returns false for openWorldHint: true (overrides readOnly)", () => {
    expect(isReadOnlyTool({ readOnlyHint: true, openWorldHint: true })).toBe(false);
  });

  it("returns false for destructiveHint + openWorldHint (both override)", () => {
    expect(isReadOnlyTool({ destructiveHint: true, openWorldHint: true })).toBe(false);
  });

  it("returns true for readOnly + idempotent (idempotent is irrelevant)", () => {
    expect(isReadOnlyTool({ readOnlyHint: true, idempotentHint: true })).toBe(true);
  });
});
