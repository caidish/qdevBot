/**
 * Unit tests for the qdevBot subagent system.
 * Covers types, config, role registry, transcript logger, submit_result tool,
 * tool factory, prompt builder, and SubagentRunner lifecycle.
 *
 * Follows patterns from test-planning-e2e.ts and test-agent.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, cpSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import type { ToolAnnotations } from "../src/mcp/types.js";
import type { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import type {
  SubagentRole,
  RoleConfig,
  SubagentResult,
  SubagentRunOptions,
  SubagentConfig,
} from "../src/subagent/types.js";
import { KNOWN_DEFAULT_ROLES, resolveRoleConfig } from "../src/subagent/role-registry.js";
import { TranscriptLogger } from "../src/subagent/transcript.js";
import { buildSubagentPrompt, buildTaskMessage } from "../src/subagent/prompt-builder.js";
import { createSubagentTools, type ToolFactoryDeps } from "../src/subagent/tool-factory.js";
import { createSubmitResultTool, type SubmitResultPayload } from "../src/tools/submit-result.js";
import { resolveSubagentConfig, resolveToolsConfig, splitOldConfig, composeConfig, type QdevBotConfig } from "../src/config.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";
import { MemoryManager } from "../src/memory/index.js";

// Helper: build a Map<string, RoleConfig> from KNOWN_DEFAULT_ROLES so tests can
// call the new resolveRoleConfig(role, loaded, configOverrides?, runtimeOverrides?).
function loadedFromDefaults(): Map<string, RoleConfig> {
  const m = new Map<string, RoleConfig>();
  for (const [k, v] of Object.entries(KNOWN_DEFAULT_ROLES)) m.set(k, { ...v });
  return m;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORKSPACE_DIR = resolve(__dirname, "..", "workspace");

// ── Shared Helpers ──────────────────────────────────────────────────────

/** Parse JSON from tool result content. */
function parseResult(result: any): any {
  return JSON.parse(result.content[0].text);
}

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
    search: () => tools.map((t) => ({ name: t.name, description: `Mock ${t.name}` })),
    describe: async (name: string) => {
      const found = tools.find((t) => t.name === name);
      return found ? { name: found.name, description: `Mock ${found.name}`, inputSchema: {} } : null;
    },
    getParamFilter: () => ({ enabled: false, drivers: {} }),
    setParamFilter: () => {},
    listResources: async () => [],
    readResource: async () => "",
    connect: async () => {},
    disconnect: async () => {},
  } as unknown as InstrMCPAdapter;
}

/** Minimal QdevBotConfig for testing. */
function minimalConfig(overrides?: Partial<QdevBotConfig>): QdevBotConfig {
  return {
    models: { providers: {} },
    agent: { defaultModel: "anthropic/claude-sonnet-4-5", workspace: "/tmp", thinkingLevel: "high" },
    mcp: {},
    ...overrides,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Category 1: Types & Config
// ═══════════════════════════════════════════════════════════════════════

describe("SubagentRole type", () => {
  it("all 4 role strings are valid SubagentRole values", () => {
    const roles: SubagentRole[] = ["scout", "worker", "analyst", "planner"];
    expect(roles).toHaveLength(4);
    for (const r of roles) {
      expect(["scout", "worker", "analyst", "planner"]).toContain(r);
    }
  });
});

describe("RoleConfig interface", () => {
  it("can construct a valid RoleConfig object", () => {
    const config: RoleConfig = {
      role: "scout",
      label: "Scout",
      promptBody: "Scout role body.",
      workspaceFiles: ["SOUL.md", "INSTRUMENTS.md"],
      baseTools: ["read"],
      customTools: ["instrmcp", "memory_search", "submit_result"],
      mcpAccess: "shared-readonly",
      maxTurns: 100,
      maxTokens: 200_000,
    };
    expect(config.role).toBe("scout");
    expect(config.mcpAccess).toBe("shared-readonly");
    expect(config.maxTurns).toBe(100);
  });
});

describe("SubagentResult interface", () => {
  it("can construct completed result", () => {
    const result: SubagentResult = {
      role: "scout",
      task: "List instruments",
      status: "completed",
      findings: ["Found 3 instruments"],
      warnings: [],
      dataPaths: [],
      tokenUsage: { inputTokens: 5000, outputTokens: 2000, totalTokens: 7000, turns: 3 },
      transcriptPath: "/tmp/test.md",
    };
    expect(result.status).toBe("completed");
    expect(result.findings).toHaveLength(1);
  });

  it("supports error status with errorMessage", () => {
    const result: SubagentResult = {
      role: "worker",
      task: "Run 1D sweep",
      status: "error",
      findings: [],
      warnings: [],
      dataPaths: [],
      tokenUsage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, turns: 1 },
      transcriptPath: "/tmp/log.md",
      errorMessage: "MCP connection refused",
    };
    expect(result.status).toBe("error");
    expect(result.errorMessage).toBe("MCP connection refused");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 2: Config Resolution
// ═══════════════════════════════════════════════════════════════════════

describe("resolveSubagentConfig", () => {
  it("returns defaults when no subagent config provided", () => {
    const config = minimalConfig();
    const result = resolveSubagentConfig(config);
    expect(result.enabled).toBe(true);
    expect(result.logDir).toContain("subagent-logs");
    expect(result.maxLogFiles).toBe(100);
    expect(result.roles).toEqual({});
  });

  it("merges user overrides with defaults", () => {
    const config = minimalConfig({
      subagent: { enabled: false, maxLogFiles: 50, roles: { scout: { maxTokens: 100_000 } } },
    });
    const result = resolveSubagentConfig(config);
    expect(result.enabled).toBe(false);
    expect(result.maxLogFiles).toBe(50);
    expect(result.roles.scout?.maxTokens).toBe(100_000);
  });

  it("preserves default logDir when not overridden", () => {
    const config = minimalConfig({ subagent: { maxLogFiles: 25 } });
    const result = resolveSubagentConfig(config);
    expect(result.logDir).toContain("subagent-logs");
    expect(result.maxLogFiles).toBe(25);
  });
});

describe("SubagentConfig round-trip via splitOldConfig/composeConfig", () => {
  it("survives split → compose round-trip", () => {
    const config = minimalConfig({
      subagent: { enabled: true, maxLogFiles: 50, roles: { scout: { maxTokens: 100_000 } } },
    });
    const { model, instrMcp, genericMcp, setting } = splitOldConfig(config);
    const reassembled = composeConfig(model, instrMcp, genericMcp, setting);
    expect(reassembled.subagent?.enabled).toBe(true);
    expect(reassembled.subagent?.maxLogFiles).toBe(50);
    expect(reassembled.subagent?.roles?.scout?.maxTokens).toBe(100_000);
  });

  it("omits subagent key when empty", () => {
    const config = minimalConfig();
    const { model, instrMcp, genericMcp, setting } = splitOldConfig(config);
    const reassembled = composeConfig(model, instrMcp, genericMcp, setting);
    expect(reassembled.subagent).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 3: Role Registry
// ═══════════════════════════════════════════════════════════════════════

describe("KNOWN_DEFAULT_ROLES", () => {
  it("has all 4 roles", () => {
    const roles = Object.keys(KNOWN_DEFAULT_ROLES);
    expect(roles).toHaveLength(4);
    expect(roles).toContain("scout");
    expect(roles).toContain("worker");
    expect(roles).toContain("analyst");
    expect(roles).toContain("planner");
  });

  it("scout: read-only base, shared-readonly MCP, correct workspace files", () => {
    const s = KNOWN_DEFAULT_ROLES.scout;
    expect(s.baseTools).toEqual(["read"]);
    expect(s.customTools).toEqual(["instrmcp", "safety_check", "memory_search", "submit_result"]);
    expect(s.mcpAccess).toBe("shared-readonly");
    expect(s.workspaceFiles).toEqual(["SOUL.md", "INSTRUMENTS.md"]);
    expect(s.maxTurns).toBe(100);
    expect(s.maxTokens).toBe(200_000);
  });

  it("worker: read+bash+write base, own-readwrite MCP, includes safety_check", () => {
    const w = KNOWN_DEFAULT_ROLES.worker;
    expect(w.baseTools).toEqual(["read", "bash", "write"]);
    expect(w.customTools).toContain("safety_check");
    expect(w.customTools).toContain("instrmcp");
    expect(w.customTools).toContain("submit_result");
    expect(w.mcpAccess).toBe("own-readwrite");
    expect(w.workspaceFiles).toContain("SAFETY.md");
    expect(w.workspaceFiles).toContain("WORKFLOW.md");
  });

  it("analyst: read+bash+write base (edit removed Phase 1), shared-readonly MCP, includes patch+safety_check", () => {
    const a = KNOWN_DEFAULT_ROLES.analyst;
    expect(a.baseTools).toEqual(["read", "bash", "write"]);
    expect(a.customTools).toContain("patch");
    expect(a.customTools).toContain("multi_patch");
    expect(a.customTools).toContain("fs_search");
    expect(a.customTools).toContain("find_files");
    expect(a.customTools).toContain("instrmcp");
    expect(a.customTools).toContain("safety_check");
    expect(a.customTools).toContain("memory_search");
    expect(a.customTools).toContain("submit_result");
    expect(a.mcpAccess).toBe("shared-readonly");
    expect(a.workspaceFiles).toEqual(["SOUL.md", "TOOLS.md"]);
  });

  it("planner: read-only base, shared-readonly MCP, all workspace files", () => {
    const p = KNOWN_DEFAULT_ROLES.planner;
    expect(p.baseTools).toEqual(["read"]);
    expect(p.customTools).toContain("instrmcp");
    expect(p.customTools).toContain("safety_check");
    expect(p.customTools).toContain("memory_search");
    expect(p.customTools).toContain("submit_result");
    expect(p.mcpAccess).toBe("shared-readonly");
    expect(p.workspaceFiles).toEqual(["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"]);
  });

  it("no role includes delegate, check_background, measurement_plan", () => {
    const forbidden = ["delegate", "check_background", "measurement_plan"];
    for (const [role, config] of Object.entries(KNOWN_DEFAULT_ROLES)) {
      for (const tool of forbidden) {
        expect(config.baseTools).not.toContain(tool);
        expect(config.customTools).not.toContain(tool);
      }
    }
  });

  it("no role includes memory_save", () => {
    for (const [role, config] of Object.entries(KNOWN_DEFAULT_ROLES)) {
      expect(config.customTools).not.toContain("memory_save");
    }
  });
});

describe("Workspace role prompts", () => {
  it("requires visible-prompt pre-submit audit for research and analyst roles", () => {
    for (const roleFile of ["qdev-research.md", "analyst.md"]) {
      const prompt = readFileSync(join(WORKSPACE_DIR, "agents", roleFile), "utf-8");
      expect(prompt).toContain("Before calling `submit_result`");
      expect(prompt).toContain("Re-read the task prompt's `## What to submit` section");
      expect(prompt).toContain("verify each requested item is covered");
      expect(prompt).toContain("Scope conclusions to what the visible prompt, files, and data support");
      expect(prompt).toContain("Report quantitative claims concisely with units and uncertainty");
      expect(prompt).toContain("Audit only against the visible task prompt");
      expect(prompt).not.toMatch(/rubric|rubric_audit|task\.json|evaluation_criteria|answer/i);
    }
  });
});

describe("resolveRoleConfig", () => {
  it("returns scout defaults when no overrides", () => {
    const resolved = resolveRoleConfig("scout", loadedFromDefaults());
    expect(resolved).toEqual(KNOWN_DEFAULT_ROLES.scout);
  });

  it("applies user config overrides to scout", () => {
    const resolved = resolveRoleConfig("scout", loadedFromDefaults(), { scout: { maxTokens: 100_000 } });
    expect(resolved!.maxTokens).toBe(100_000);
    // Other fields unchanged
    expect(resolved!.baseTools).toEqual(["read"]);
    expect(resolved!.mcpAccess).toBe("shared-readonly");
    expect(resolved!.role).toBe("scout");
  });

  it("applies runtime overrides on top of config overrides", () => {
    const resolved = resolveRoleConfig(
      "worker",
      loadedFromDefaults(),
      { worker: { maxTokens: 150_000 } },
      { model: "anthropic/claude-haiku-4-5", thinkingLevel: "off" },
    );
    expect(resolved!.maxTokens).toBe(150_000);
    expect(resolved!.model).toBe("anthropic/claude-haiku-4-5");
    expect(resolved!.thinkingLevel).toBe("off");
    expect(resolved!.role).toBe("worker");
  });

  it("preserves defaults for missing override fields", () => {
    const resolved = resolveRoleConfig("analyst", loadedFromDefaults(), {}, {});
    expect(resolved).toEqual(KNOWN_DEFAULT_ROLES.analyst);
  });

  it("role field always matches the requested role", () => {
    // Even if overrides try to change it
    const resolved = resolveRoleConfig("planner", loadedFromDefaults(), undefined, { role: "scout" as any });
    expect(resolved!.role).toBe("planner");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 4: TranscriptLogger
// ═══════════════════════════════════════════════════════════════════════

describe("TranscriptLogger", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-transcript-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("captures user and assistant messages", () => {
    const logger = new TranscriptLogger("scout", "List instruments", tmpDir);
    logger.logUser("List all available instruments");
    logger.logAssistant("I found 3 instruments: dac1, dac2, lockin1.");
    expect(logger.entryCount).toBe(2);
  });

  it("captures tool call and result events", () => {
    const logger = new TranscriptLogger("worker", "Run sweep", tmpDir);
    logger.logToolCall("instrmcp", { status: true });
    logger.logToolResult("instrmcp", '{"connected": true, "toolCount": 23}');
    expect(logger.entryCount).toBe(2);
  });

  it("writes markdown file to disk", () => {
    const logger = new TranscriptLogger("scout", "Test task", tmpDir);
    logger.logUser("hello");
    logger.logAssistant("world");
    const filePath = logger.save();

    expect(existsSync(filePath)).toBe(true);
    const content = readFileSync(filePath, "utf-8");
    expect(content).toContain("# Subagent Transcript: scout");
    expect(content).toContain("**Task:** Test task");
    expect(content).toContain("hello");
    expect(content).toContain("world");
    expect(content).toContain("User");
    expect(content).toContain("Assistant");
  });

  it("file path matches {ts}-{role}.md pattern", () => {
    const logger = new TranscriptLogger("analyst", "Analyze data", tmpDir);
    logger.logUser("start");
    const filePath = logger.save();
    const filename = filePath.split("/").pop()!;
    expect(filename).toMatch(/-analyst\.md$/);
  });

  it("includes tool calls with formatted args in markdown", () => {
    const logger = new TranscriptLogger("worker", "Run sweep", tmpDir);
    logger.logToolCall("instrmcp", { tool: "measureit_sweep1d", args: { start: -1, stop: 0 } });
    logger.logToolResult("instrmcp", '{"status": "completed"}');
    const filePath = logger.save();

    const content = readFileSync(filePath, "utf-8");
    expect(content).toContain("Tool Call");
    expect(content).toContain("instrmcp");
    expect(content).toContain("measureit_sweep1d");
    expect(content).toContain("Tool Result");
  });

  it("truncates very long tool results", () => {
    const logger = new TranscriptLogger("scout", "Big result", tmpDir);
    const longResult = "x".repeat(5000);
    logger.logToolResult("instrmcp", longResult);
    const filePath = logger.save();

    const content = readFileSync(filePath, "utf-8");
    expect(content).toContain("truncated");
    expect(content).toContain("5000 bytes");
    // Content should be less than the full 5000 chars
    expect(content.length).toBeLessThan(5000 + 1000); // 1000 for header/formatting
  });

  it("creates log directory if it doesn't exist", () => {
    const nestedDir = join(tmpDir, "nested", "logs");
    const logger = new TranscriptLogger("planner", "Plan task", nestedDir);
    logger.logUser("create dir");
    const filePath = logger.save();

    expect(existsSync(nestedDir)).toBe(true);
    expect(existsSync(filePath)).toBe(true);
  });

  it("cleans up old log files when over maxLogFiles", () => {
    // Create 5 existing log files
    mkdirSync(tmpDir, { recursive: true });
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(tmpDir, `2026-02-14T0${i}-00-00-000Z-scout.md`), `Log ${i}`);
    }

    // maxLogFiles=3 → should clean up 2 oldest before writing the new one
    const logger = new TranscriptLogger("scout", "New task", tmpDir, 3);
    logger.logUser("test");
    logger.save();

    const files = require("fs").readdirSync(tmpDir).filter((f: string) => f.endsWith(".md"));
    // Should have at most 3 (maxLogFiles limit, after cleanup + new write)
    expect(files.length).toBeLessThanOrEqual(3);
  });

  it("records entry count correctly across different event types", () => {
    const logger = new TranscriptLogger("analyst", "Mixed events", tmpDir);
    logger.logUser("start analysis");
    logger.logToolCall("bash", { command: "python analyze.py" });
    logger.logToolResult("bash", "Analysis complete");
    logger.logAssistant("Here are the results...");
    logger.logToolCall("write", { path: "/tmp/results.txt" });
    logger.logToolResult("write", "File written");
    expect(logger.entryCount).toBe(6);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 5: submit_result Tool
// ═══════════════════════════════════════════════════════════════════════

describe("submit_result tool", () => {
  it("fires callback with structured SubmitResultPayload", async () => {
    const callback = vi.fn();
    const tool = createSubmitResultTool(callback);

    expect(tool.name).toBe("submit_result");

    const result = await tool.execute("tc-1", {
      status: "completed",
      findings: ["Found dac1 (MockDAC)", "Found lockin1 (SR830)"],
      warnings: ["dac1.ch01 at unusual voltage"],
      data_paths: ["/tmp/data.csv"],
    }, undefined, undefined, undefined as any);

    expect(callback).toHaveBeenCalledOnce();
    const payload: SubmitResultPayload = callback.mock.calls[0][0];
    expect(payload.status).toBe("completed");
    expect(payload.findings).toEqual(["Found dac1 (MockDAC)", "Found lockin1 (SR830)"]);
    expect(payload.warnings).toEqual(["dac1.ch01 at unusual voltage"]);
    expect(payload.dataPaths).toEqual(["/tmp/data.csv"]);
  });

  it("returns success confirmation to subagent", async () => {
    const callback = vi.fn();
    const tool = createSubmitResultTool(callback);

    const result = await tool.execute("tc-1", {
      status: "completed",
      findings: ["Done"],
    }, undefined, undefined, undefined as any);

    const data = parseResult(result);
    expect(data.acknowledged).toBe(true);
    expect(data.message).toContain("submitted successfully");
  });

  it("handles missing optional fields with defaults", async () => {
    const callback = vi.fn();
    const tool = createSubmitResultTool(callback);

    await tool.execute("tc-1", {
      status: "partial",
      findings: ["Partial result"],
      // warnings, data_paths, error_message all missing
    }, undefined, undefined, undefined as any);

    const payload: SubmitResultPayload = callback.mock.calls[0][0];
    expect(payload.warnings).toEqual([]);
    expect(payload.dataPaths).toEqual([]);
    expect(payload.errorMessage).toBeUndefined();
  });

  it("passes error_message when status is error", async () => {
    const callback = vi.fn();
    const tool = createSubmitResultTool(callback);

    await tool.execute("tc-1", {
      status: "error",
      findings: [],
      error_message: "MCP connection refused",
    }, undefined, undefined, undefined as any);

    const payload: SubmitResultPayload = callback.mock.calls[0][0];
    expect(payload.status).toBe("error");
    expect(payload.errorMessage).toBe("MCP connection refused");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 6: Tool Factory
// ═══════════════════════════════════════════════════════════════════════

describe("Read-only MCP wrapper", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-toolfactory-test-"));
    memoryManager = new MemoryManager(join(tmpDir, "memory"));
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows status, search, describe operations", async () => {
    const adapter = createMockAdapter([
      { name: "qcodes_instrument_info", annotations: { readOnlyHint: true } },
    ]);

    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.scout, {
      cwd: tmpDir,
      parentAdapter: adapter,
      memoryManager,
      indexer: null,
      resultCallback: vi.fn(),
      workspaceDir: tmpDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    });

    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;
    expect(instrmcp).toBeDefined();

    // Status works
    const statusResult = await instrmcp.execute("tc-1", { status: true }, undefined, undefined, undefined as any);
    const statusData = parseResult(statusResult);
    expect(statusData.connected).toBe(true);

    // Search works
    const searchResult = await instrmcp.execute("tc-2", { search: "instrument" }, undefined, undefined, undefined as any);
    const searchData = parseResult(searchResult);
    expect(searchData.results).toBeDefined();

    // Describe works
    const descResult = await instrmcp.execute("tc-3", { describe: "qcodes_instrument_info" }, undefined, undefined, undefined as any);
    const descData = parseResult(descResult);
    expect(descData.name).toBe("qcodes_instrument_info");
  });

  it("allows call for tools with readOnlyHint: true", async () => {
    const adapter = createMockAdapter(
      [{ name: "qcodes_instrument_info", annotations: { readOnlyHint: true } }],
      { content: [{ type: "text", text: JSON.stringify({ instruments: ["dac1"] }) }] },
    );

    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.scout, {
      cwd: tmpDir,
      parentAdapter: adapter,
      memoryManager,
      indexer: null,
      resultCallback: vi.fn(),
      workspaceDir: tmpDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    });

    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;
    const result = await instrmcp.execute("tc-1", {
      tool: "qcodes_instrument_info",
      args: { name: "*" },
    }, undefined, undefined, undefined as any);

    const data = parseResult(result);
    expect(data.error).toBeUndefined();
    expect(data.instruments).toBeDefined();
  });

  it("blocks call for tools without readOnlyHint", async () => {
    const adapter = createMockAdapter([
      { name: "qcodes_set_parameter", annotations: { destructiveHint: true } },
    ]);

    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.scout, {
      cwd: tmpDir,
      parentAdapter: adapter,
      memoryManager,
      indexer: null,
      resultCallback: vi.fn(),
      workspaceDir: tmpDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    });

    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;
    const result = await instrmcp.execute("tc-1", {
      tool: "qcodes_set_parameter",
      args: { name: "dac_ch1", value: 0.5 },
    }, undefined, undefined, undefined as any);

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
    expect(data.tool).toBe("qcodes_set_parameter");
    expect(data.message).toContain("not read-only");
  });

  it("blocks call for tools with no annotations (deny-by-default)", async () => {
    // Tool exists in adapter but has NO annotations (undefined) — should be blocked
    const adapter = createMockAdapter([
      { name: "custom_unknown_tool" }, // no annotations property
    ]);

    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.scout, {
      cwd: tmpDir,
      parentAdapter: adapter,
      memoryManager,
      indexer: null,
      resultCallback: vi.fn(),
      workspaceDir: tmpDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    });

    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;
    const result = await instrmcp.execute("tc-1", {
      tool: "custom_unknown_tool",
      args: {},
    }, undefined, undefined, undefined as any);

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
    expect(data.tool).toBe("custom_unknown_tool");
    expect(data.message).toContain("not read-only");
  });

  it("blocks param_hide and param_show", async () => {
    const adapter = createMockAdapter([]);

    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.scout, {
      cwd: tmpDir,
      parentAdapter: adapter,
      memoryManager,
      indexer: null,
      resultCallback: vi.fn(),
      workspaceDir: tmpDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    });

    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    // param_hide blocked
    const hideResult = await instrmcp.execute("tc-1", { param_hide: "MockDAC.*.smc" }, undefined, undefined, undefined as any);
    expect(parseResult(hideResult).error).toBe("read_only_access");

    // param_show blocked
    const showResult = await instrmcp.execute("tc-2", { param_show: "MockDAC.*.voltage" }, undefined, undefined, undefined as any);
    expect(parseResult(showResult).error).toBe("read_only_access");
  });
});

describe("Tool factory — role tool sets", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-toolset-test-"));
    memoryManager = new MemoryManager(join(tmpDir, "memory"));
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDeps(adapter?: InstrMCPAdapter): ToolFactoryDeps {
    return {
      cwd: tmpDir,
      parentAdapter: adapter ?? null,
      memoryManager,
      indexer: null,
      resultCallback: vi.fn(),
      workspaceDir: tmpDir,
      toolsConfig: resolveToolsConfig({} as any),
      hooksConfig: DEFAULT_HOOKS,
    };
  }

  it("scout gets only read as base tool", async () => {
    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.scout, makeDeps());
    expect(Object.keys(toolSet.baseToolsOverride)).toEqual(["read"]);
    expect(toolSet.ownAdapter).toBeNull();
  });

  it("worker gets read, bash, write as base tools", async () => {
    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.worker, makeDeps());
    expect(Object.keys(toolSet.baseToolsOverride)).toContain("read");
    expect(Object.keys(toolSet.baseToolsOverride)).toContain("bash");
    expect(Object.keys(toolSet.baseToolsOverride)).toContain("write");
  });

  it("passes the configured bash shell path to subagent tools", async () => {
    const missingShell = join(tmpDir, "missing-bash");
    const deps = makeDeps();
    deps.toolsConfig = resolveToolsConfig({
      tools: { bash: { shellPath: missingShell } },
    } as QdevBotConfig);
    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.worker, deps);

    const result = await toolSet.baseToolsOverride.bash!.execute(
      "configured-subagent-shell",
      { command: "true" },
    );

    expect(result.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining(`Custom shell path not found: ${missingShell}`),
      }),
    ]);
  });

  it("analyst gets read, bash, write as base tools (edit removed in Phase 1)", async () => {
    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.analyst, makeDeps());
    expect(Object.keys(toolSet.baseToolsOverride)).toContain("read");
    expect(Object.keys(toolSet.baseToolsOverride)).toContain("bash");
    expect(Object.keys(toolSet.baseToolsOverride)).toContain("write");
    expect(Object.keys(toolSet.baseToolsOverride)).not.toContain("edit");
  });

  it("planner gets only read as base tool", async () => {
    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.planner, makeDeps());
    expect(Object.keys(toolSet.baseToolsOverride)).toEqual(["read"]);
  });

  it("no delegate tool in any subagent role tool set", async () => {
    for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES[role], makeDeps());
      const allToolNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      expect(allToolNames).not.toContain("delegate");
    }
  });

  it("memory_search present, memory_save absent for all roles", async () => {
    for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES[role], makeDeps());
      const customNames = toolSet.customTools.map((t) => t.name);
      expect(customNames).toContain("memory_search");
      expect(customNames).not.toContain("memory_save");
    }
  });

  it("submit_result present in all roles", async () => {
    for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES[role], makeDeps());
      const customNames = toolSet.customTools.map((t) => t.name);
      expect(customNames).toContain("submit_result");
    }
  });

  it("no check_background, measurement_plan tools in any role", async () => {
    const forbidden = ["check_background", "measurement_plan"];
    for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES[role], makeDeps());
      const allToolNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      for (const f of forbidden) {
        expect(allToolNames).not.toContain(f);
      }
    }
  });

  it("all roles get safety_check", async () => {
    for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES[role], makeDeps());
      const names = toolSet.customTools.map((t) => t.name);
      expect(names).toContain("safety_check");
    }
  });

  it("scout/analyst/planner get shared-readonly instrmcp, worker gets own", async () => {
    const adapter = createMockAdapter([]);
    // Shared-readonly roles: instrmcp description mentions READ-ONLY
    for (const role of ["scout", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES[role], { ...makeDeps(adapter), parentAdapter: adapter });
      const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp");
      expect(instrmcp).toBeDefined();
      expect(instrmcp!.description).toContain("READ-ONLY");
      expect(toolSet.ownAdapter).toBeNull();
    }
  });

  it("worker with no mcpConfig gets null adapter proxy", async () => {
    const toolSet = await createSubagentTools(KNOWN_DEFAULT_ROLES.worker, {
      ...makeDeps(),
      mcpConfig: undefined,
    });
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp");
    expect(instrmcp).toBeDefined();
    expect(toolSet.ownAdapter).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 7: Prompt Builder
// ═══════════════════════════════════════════════════════════════════════

describe("Prompt builder", () => {
  it("includes role-specific prompt from workspace/subagent/ROLE.md", () => {
    const prompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.scout, WORKSPACE_DIR, "List instruments");
    // Should contain scout-specific content from workspace/subagent/SCOUT.md
    expect(prompt).toContain("Scout");
  });

  it("includes only configured workspace files", () => {
    const scoutPrompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.scout, WORKSPACE_DIR, "Task");
    // Scout has SOUL.md, INSTRUMENTS.md
    expect(scoutPrompt).toContain("<!-- SOUL.md -->");
    expect(scoutPrompt).toContain("<!-- INSTRUMENTS.md -->");
    // Should NOT contain files not in scout's workspaceFiles
    expect(scoutPrompt).not.toContain("<!-- WORKFLOW.md -->");
    expect(scoutPrompt).not.toContain("<!-- TOOLS.md -->");
    expect(scoutPrompt).not.toContain("<!-- SAFETY.md -->");
  });

  it("planner includes all workspace files", () => {
    const plannerPrompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.planner, WORKSPACE_DIR, "Plan task");
    expect(plannerPrompt).toContain("<!-- SOUL.md -->");
    expect(plannerPrompt).toContain("<!-- SAFETY.md -->");
    expect(plannerPrompt).toContain("<!-- INSTRUMENTS.md -->");
    expect(plannerPrompt).toContain("<!-- WORKFLOW.md -->");
    expect(plannerPrompt).toContain("<!-- TOOLS.md -->");
  });

  it("includes submit_result instructions", () => {
    const prompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.scout, WORKSPACE_DIR, "Task");
    expect(prompt).toContain("submit_result");
    expect(prompt).toContain("findings");
    expect(prompt).toContain("warnings");
    expect(prompt).toContain("data_paths");
  });

  it("includes tool listing for the role", () => {
    const scoutPrompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.scout, WORKSPACE_DIR, "Task");
    expect(scoutPrompt).toContain("Available Tools");
    expect(scoutPrompt).toContain("read");
    expect(scoutPrompt).toContain("instrmcp");
    expect(scoutPrompt).toContain("memory_search");
    expect(scoutPrompt).toContain("submit_result");
  });

  it("includes budget notice with token limit", () => {
    const prompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.scout, WORKSPACE_DIR, "Task");
    expect(prompt).toContain("Budget");
    expect(prompt).toContain("200,000");
    expect(prompt).toContain("100 turns");
  });

  it("uses fallback prompt when role template file is missing", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-prompt-test-"));
    // Copy workspace without subagent dir
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    rmSync(join(tmpDir, "subagent"), { recursive: true, force: true });

    const prompt = buildSubagentPrompt(KNOWN_DEFAULT_ROLES.scout, tmpDir, "Explore instruments");
    expect(prompt).toContain("Scout");
    expect(prompt).toContain("explore");

    rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("buildTaskMessage", () => {
  it("includes task in message", () => {
    const msg = buildTaskMessage("List all available instruments");
    expect(msg).toContain("## Task");
    expect(msg).toContain("List all available instruments");
  });

  it("includes context when provided", () => {
    const msg = buildTaskMessage("Run sweep", "Parent measured pinch-off at -1.2V");
    expect(msg).toContain("## Context from Parent");
    expect(msg).toContain("Parent measured pinch-off at -1.2V");
  });

  it("omits context section when no context", () => {
    const msg = buildTaskMessage("Simple task");
    expect(msg).not.toContain("Context from Parent");
  });

  it("includes submit_result instructions", () => {
    const msg = buildTaskMessage("Any task");
    expect(msg).toContain("submit_result");
    expect(msg).toContain("partial");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Category 8: SubagentRunner Lifecycle
// Moved to tests/test-subagent-runner.ts (requires vi.mock for Pi-Agent SDK)
// ═══════════════════════════════════════════════════════════════════════
