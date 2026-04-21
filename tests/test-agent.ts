/**
 * Tests for qdevBot agent core functionality.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  loadConfig, parseModelRef, getQdevBotDir, removeUserDir,
  splitOldConfig, composeConfig,
  type QdevBotConfig, type ModelConfig, type InstrMCPConfig, type GenericMCPConfig, type SettingConfig,
} from "../src/config.js";
import {
  loadWorkspaceContext,
  loadSkills,
  loadMemory,
  loadCategorizedMemory,
  checkWorkspaceIntegrity,
  EXPECTED_WORKSPACE_FILES,
} from "../src/context.js";
import {
  buildQdevBotSystemPrompt,
  PromptMode,
} from "../src/prompts/index.js";
import { createBaseToolsOverride, createCustomTools } from "../src/tools/index.js";
import { MemoryManager } from "../src/memory/index.js";
import { PlanManager } from "../src/planning/index.js";
import { wrapWriteForPlanMode, wrapEditForPlanMode, wrapBashForPlanMode } from "../src/planning/sandbox.js";
import {
  createAutoRecallTransform,
  extractLastUserText,
  formatRecalledMemories,
  sanitizeForSearch,
} from "../src/memory/auto-recall.js";
import { resolveAutoRecallConfig, type QdevBotConfig } from "../src/config.js";
import { resolve, dirname, join } from "path";
import { fileURLToPath } from "url";
import { mkdtempSync, rmSync, cpSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORKSPACE_DIR = resolve(__dirname, "..", "workspace");

describe("config", () => {
  it("should return default config when no config file exists", () => {
    const config = loadConfig();
    expect(config).toBeDefined();
    expect(config.agent).toBeDefined();
    expect(config.agent.thinkingLevel).toBe("high");
  });

  it("should parse model references correctly", () => {
    expect(parseModelRef("anthropic/claude-opus-4-5")).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-4-5",
    });

    expect(parseModelRef("custom-provider/my-model")).toEqual({
      provider: "custom-provider",
      modelId: "my-model",
    });

    // No slash defaults to anthropic
    expect(parseModelRef("claude-opus-4-5")).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-4-5",
    });
  });

  it("should return expected qdevbot dir path", () => {
    const dir = getQdevBotDir();
    expect(dir).toContain(".qdevbot");
  });

  it("should export removeUserDir as a function", () => {
    expect(typeof removeUserDir).toBe("function");
  });
});

describe("config split/compose", () => {
  const fullConfig: QdevBotConfig = {
    models: {
      providers: {
        "custom-anthropic": {
          baseUrl: "https://example.com",
          apiKey: "sk-test",
          api: "anthropic-messages",
          models: [{ id: "test-model", name: "Test", reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 }, contextWindow: 200000, maxTokens: 8192 }],
        },
      },
    },
    agent: {
      defaultModel: "custom-anthropic/test-model",
      workspace: "/tmp/workspace",
      thinkingLevel: "high",
    },
    mcp: {
      instrMCP: { url: "http://localhost:8123/mcp" },
      otherServer: { command: "npx", args: ["other-server"] },
    },
    memory: { autoRecall: { enabled: true, limit: 5 } },
    background: { enabled: true, instrMcpTimeoutMs: 30000 },
    compaction: { enabled: true, autoThreshold: 85 },
    paramFilter: { enabled: true, drivers: { MockDAC: { hidden: ["*.smc"] } } },
    disabledTools: ["dangerous_tool"],
  };

  it("splitOldConfig distributes fields correctly", () => {
    const { model, instrMcp, genericMcp, setting } = splitOldConfig(fullConfig);

    // Model
    expect(model.defaultModel).toBe("custom-anthropic/test-model");
    expect(model.thinkingLevel).toBe("high");
    expect(model.providers).toHaveProperty("custom-anthropic");

    // InstrMCP: connection + paramFilter + disabledTools
    expect(instrMcp.url).toBe("http://localhost:8123/mcp");
    expect(instrMcp.paramFilter).toEqual({ enabled: true, drivers: { MockDAC: { hidden: ["*.smc"] } } });
    expect(instrMcp.disabledTools).toEqual(["dangerous_tool"]);

    // Generic MCP: everything except instrMCP
    expect(genericMcp).not.toHaveProperty("instrMCP");
    expect(genericMcp).toHaveProperty("otherServer");
    expect((genericMcp as any).otherServer.command).toBe("npx");

    // Settings
    expect(setting.memory).toEqual({ autoRecall: { enabled: true, limit: 5 } });
    expect(setting.background).toEqual({ enabled: true, instrMcpTimeoutMs: 30000 });
    expect(setting.compaction).toEqual({ enabled: true, autoThreshold: 85 });
  });

  it("splitOldConfig handles empty config", () => {
    const minimal: QdevBotConfig = {
      models: { providers: {} },
      agent: { defaultModel: "anthropic/claude-sonnet-4-5", workspace: "/tmp", thinkingLevel: "high" },
      mcp: {},
    };
    const { model, instrMcp, genericMcp, setting } = splitOldConfig(minimal);

    expect(model.providers).toEqual({});
    expect(instrMcp).toEqual({});
    expect(genericMcp).toEqual({});
    expect(setting).toEqual({});
  });

  it("composeConfig round-trips with splitOldConfig", () => {
    const { model, instrMcp, genericMcp, setting } = splitOldConfig(fullConfig);
    const reassembled = composeConfig(model, instrMcp, genericMcp, setting);

    // Core fields match
    expect(reassembled.agent.defaultModel).toBe(fullConfig.agent.defaultModel);
    expect(reassembled.agent.thinkingLevel).toBe(fullConfig.agent.thinkingLevel);
    expect(reassembled.models.providers).toEqual(fullConfig.models.providers);
    expect(reassembled.mcp.instrMCP).toEqual(fullConfig.mcp.instrMCP);
    expect(reassembled.mcp.otherServer).toEqual(fullConfig.mcp.otherServer);
    expect(reassembled.paramFilter).toEqual(fullConfig.paramFilter);
    expect(reassembled.disabledTools).toEqual(fullConfig.disabledTools);
    expect(reassembled.memory).toEqual(fullConfig.memory);
    expect(reassembled.background).toEqual(fullConfig.background);
    expect(reassembled.compaction).toEqual(fullConfig.compaction);
  });

  it("composeConfig omits instrMCP from mcp when no connection details", () => {
    const model: ModelConfig = { defaultModel: "test", thinkingLevel: "high", providers: {} };
    const instrMcp: InstrMCPConfig = { paramFilter: { enabled: true, drivers: {} } };
    const result = composeConfig(model, instrMcp, {}, {});

    expect(result.mcp).not.toHaveProperty("instrMCP");
    expect(result.paramFilter).toEqual({ enabled: true, drivers: {} });
  });

  it("composeConfig omits disabledTools when empty array", () => {
    const model: ModelConfig = { defaultModel: "test", thinkingLevel: "high", providers: {} };
    const instrMcp: InstrMCPConfig = { disabledTools: [] };
    const result = composeConfig(model, instrMcp, {}, {});

    expect(result.disabledTools).toBeUndefined();
  });

  it("composeConfig omits optional setting fields when empty", () => {
    const model: ModelConfig = { defaultModel: "test", thinkingLevel: "high", providers: {} };
    const result = composeConfig(model, {}, {}, {});

    expect(result.memory).toBeUndefined();
    expect(result.background).toBeUndefined();
    expect(result.compaction).toBeUndefined();
    expect(result.paramFilter).toBeUndefined();
    expect(result.disabledTools).toBeUndefined();
  });
});

describe("context", () => {
  it("should load only core workspace context files", () => {
    const files = loadWorkspaceContext(WORKSPACE_DIR);
    expect(files.length).toBe(2);

    const names = files.map((f) => f.name);
    expect(names).toContain("SOUL.md");
    expect(names).toContain("AGENTS.md");

    // On-demand files should NOT be loaded
    expect(names).not.toContain("WORKFLOW.md");
    expect(names).not.toContain("TOOLS.md");
    expect(names).not.toContain("INSTRUMENTS.md");
    expect(names).not.toContain("SAFETY.md");
  });

  it("should load skills", () => {
    const skills = loadSkills(WORKSPACE_DIR);
    expect(skills.length).toBe(2);

    const names = skills.map((s) => s.name);
    expect(names).toContain("skill:physicist");
    expect(names).toContain("skill:measureit");

    // Removed skills should NOT be loaded
    expect(names).not.toContain("skill:instruments");
    expect(names).not.toContain("skill:safety");
  });

  it("should return null for legacy MEMORY.md (removed)", () => {
    const memory = loadMemory(WORKSPACE_DIR);
    expect(memory).toBeNull();
  });

  it("should load categorized memory structure", () => {
    const mem = loadCategorizedMemory(WORKSPACE_DIR);
    expect(mem).toBeDefined();
    expect(mem).toHaveProperty("preferences");
    expect(mem).toHaveProperty("knowledge");
    expect(mem).toHaveProperty("procedures");
    expect(mem).toHaveProperty("todayLog");
    expect(mem).toHaveProperty("yesterdayLog");
  });

  it("should handle non-existent workspace gracefully", () => {
    const files = loadWorkspaceContext("/nonexistent/path");
    expect(files).toEqual([]);
  });
});

describe("prompts", () => {
  it("should build Full mode system prompt with all sections", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash", "edit", "write"],
      mcpToolNames: [],
    });

    expect(prompt).toBeDefined();
    expect(prompt.length).toBeGreaterThan(100);

    // Full mode includes skills, memory, heartbeat
    expect(prompt).toContain("Domain Skills");
    expect(prompt).toContain("Memory");
    expect(prompt).toContain("Heartbeat");

    // Always present sections
    expect(prompt).toContain("Available Tools");
    expect(prompt).toContain("Tool Call Instructions");
    expect(prompt).toContain("## instrMCP");
    expect(prompt).toContain("Interpreting Results");
    expect(prompt).toContain("Response Style");
  });

  it("should include memory instructions in Full mode", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash", "edit", "write"],
      mcpToolNames: [],
    });

    expect(prompt).toContain("Memory Instructions");
    expect(prompt).toContain("memory_save");
    expect(prompt).toContain("memory_search");
  });

  it("should build Sub mode prompt without skills/memory/heartbeat", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash", "edit", "write"],
      mcpToolNames: [],
    });

    expect(prompt).toBeDefined();
    expect(prompt.length).toBeGreaterThan(100);

    // Sub mode excludes skills, memory, heartbeat
    expect(prompt).not.toContain("Domain Skills");
    expect(prompt).not.toContain("Heartbeat");

    // Still has core sections
    expect(prompt).toContain("Available Tools");
    expect(prompt).toContain("Tool Call Instructions");
    expect(prompt).toContain("## instrMCP");
  });

  it("should include only core workspace context in prompt", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash", "edit", "write"],
      mcpToolNames: [],
    });

    // SOUL.md content
    expect(prompt).toContain("Physics Persona");
    // AGENTS.md content
    expect(prompt).toContain("Agent Operating Instructions");
    // AGENTS.md should reference on-demand files
    expect(prompt).toContain("Reference Files");

    // On-demand files should NOT be in the prompt
    expect(prompt).not.toContain("<!-- WORKFLOW.md -->");
    expect(prompt).not.toContain("<!-- TOOLS.md -->");
    expect(prompt).not.toContain("<!-- INSTRUMENTS.md -->");
    expect(prompt).not.toContain("<!-- SAFETY.md -->");
  });

  it("should respect section order (SOUL.md before AGENTS.md in context)", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash", "edit", "write"],
      mcpToolNames: [],
    });

    const soulIdx = prompt.indexOf("Physics Persona");
    const agentsIdx = prompt.indexOf("Agent Operating Instructions");
    expect(soulIdx).toBeLessThan(agentsIdx);
  });

  it("should include compact instrMCP proxy instructions", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: ["qcodes_list", "measureit_sweep1d"],
    });

    // Proxy pattern: compact instructions instead of full tool list
    expect(prompt).toContain("instrmcp({ status: true })");
    expect(prompt).toContain("instrmcp({ search:");
    expect(prompt).toContain("instrmcp({ describe:");
    expect(prompt).toContain("instrmcp({ tool:");
  });

  it("should include concise mode instructions", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: [],
    });

    expect(prompt).toContain("Concise Mode");
    expect(prompt).toContain("detailed: false");
    expect(prompt).toContain("detailed: true");
  });

  it("should include resource operations", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: [],
    });

    expect(prompt).toContain("instrmcp({ resources: true })");
    expect(prompt).toContain("instrmcp({ resource_uri:");
  });

  it("should include tool safety annotations when provided", () => {
    const annotations = new Map<string, import("../src/mcp/types.js").ToolAnnotations>();
    annotations.set("qcodes_instrument_info", { readOnlyHint: true });
    annotations.set("measureit_sweep1d", { destructiveHint: true });

    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: ["qcodes_instrument_info", "measureit_sweep1d"],
      mcpAnnotations: annotations,
    });

    expect(prompt).toContain("Tool Safety");
    expect(prompt).toContain("Read-only");
    expect(prompt).toContain("qcodes_instrument_info");
    expect(prompt).toContain("Destructive");
    expect(prompt).toContain("measureit_sweep1d");
  });

  it("should not include tool safety section when no annotations", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: [],
    });

    expect(prompt).not.toContain("Tool Safety");
  });
});

describe("tools", () => {
  let tmpWorkspace: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpWorkspace = mkdtempSync(join(tmpdir(), "qdevbot-test-ws-"));
    cpSync(WORKSPACE_DIR, tmpWorkspace, { recursive: true });
    memoryManager = new MemoryManager(`${tmpWorkspace}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpWorkspace, { recursive: true, force: true });
  });

  it("should create base tools override with 4 tools", () => {
    const tools = createBaseToolsOverride("/tmp/test");
    expect(Object.keys(tools)).toEqual(["read", "bash", "edit", "write"]);

    // Each should be an AgentTool with execute function
    for (const [name, tool] of Object.entries(tools)) {
      expect(tool.name).toBe(name);
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("should create custom tools with explicit MemoryManager", () => {
    const tools = createCustomTools(null, memoryManager);
    expect(tools.length).toBe(5);

    const names = tools.map((t) => t.name);
    expect(names).toContain("instrmcp");
    expect(names).toContain("safety_check");
    expect(names).toContain("measurement_plan");
    expect(names).toContain("memory_save");
    expect(names).toContain("memory_search");
  });

  it("safety_check should pass valid parameters", async () => {
    const tools = createCustomTools(null, memoryManager);
    const safetyTool = tools.find((t) => t.name === "safety_check")!;

    const result = await safetyTool.execute(
      "test-1",
      {
        sweep_type: "1d",
        parameters: [{ name: "Vg1", start: -1.0, stop: 0.0, step: 0.01 }],
        inter_delay: 0.02,
      },
      undefined,
      undefined,
      undefined as any,
    );

    expect(result.content[0]).toHaveProperty("text");
    expect((result.content[0] as any).text).toContain("PASSED");
  });

  it("safety_check should warn on unsafe parameters", async () => {
    const tools = createCustomTools(null, memoryManager);
    const safetyTool = tools.find((t) => t.name === "safety_check")!;

    const result = await safetyTool.execute(
      "test-2",
      {
        sweep_type: "2d",
        parameters: [{ name: "Vg1", start: -10.0, stop: 10.0, step: 0.0001 }],
        inter_delay: 0.005,
        outer_delay: 0.05,
      },
      undefined,
      undefined,
      undefined as any,
    );

    const text = (result.content[0] as any).text;
    expect(text).toContain("WARNING");
    expect(text).toContain("inter_delay");
    expect(text).toContain("outer_delay");
    expect(text).toContain("CAUTION");
  });

  it("measurement_plan should return structured plan", async () => {
    const tools = createCustomTools(null, memoryManager);
    const planTool = tools.find((t) => t.name === "measurement_plan")!;

    const result = await planTool.execute(
      "test-3",
      {
        task: "Pinch-off characterization",
        device_type: "quantum_dot",
        available_gates: ["Vg1", "Vg2"],
      },
      undefined,
      undefined,
      undefined as any,
    );

    const plan = JSON.parse((result.content[0] as any).text);
    expect(plan.task).toBe("Pinch-off characterization");
    expect(plan.device_type).toBe("quantum_dot");
    expect(plan.steps).toHaveLength(4);
  });

  it("memory_save should save and return status", async () => {
    const tools = createCustomTools(null, memoryManager);
    const saveTool = tools.find((t) => t.name === "memory_save")!;

    const result = await saveTool.execute(
      "test-mem-1",
      {
        category: "knowledge",
        content: "QPC1 pinch-off is at -1.2V",
        tags: ["QPC1", "pinch-off"],
      },
      undefined,
      undefined,
      undefined as any,
    );

    const resp = JSON.parse((result.content[0] as any).text);
    expect(resp.status).toBe("saved");
    expect(resp.category).toBe("knowledge");
    expect(resp.tags).toEqual(["QPC1", "pinch-off"]);
  });

  it("memory_search should return results or no_results", async () => {
    const tools = createCustomTools(null, memoryManager);
    const searchTool = tools.find((t) => t.name === "memory_search")!;

    const result = await searchTool.execute(
      "test-mem-2",
      {
        query: "nonexistent query xyz123",
      },
      undefined,
      undefined,
      undefined as any,
    );

    const resp = JSON.parse((result.content[0] as any).text);
    // Either no_results or found — both are valid
    expect(["no_results", "found"]).toContain(resp.status);
  });
});

describe("events", () => {
  it("subscribeToSession should be importable", async () => {
    const { subscribeToSession } = await import("../src/events.js");
    expect(typeof subscribeToSession).toBe("function");
  });
});

describe("mcp", () => {
  it("InstrMCPManager should be importable", async () => {
    const { InstrMCPManager } = await import("../src/mcp/manager.js");
    expect(typeof InstrMCPManager).toBe("function");
  });

  it("InstrMCPManager should start disconnected", async () => {
    const { InstrMCPManager } = await import("../src/mcp/manager.js");
    const mgr = new InstrMCPManager({
      command: "nonexistent",
      args: [],
    });
    expect(mgr.isConnected()).toBe(false);
    expect(mgr.getToolNames()).toEqual([]);
  });
});

describe("auto-recall", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-autorecall-test-"));
    memoryManager = new MemoryManager(tmpDir);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extractLastUserText should return text from string content", () => {
    const messages = [
      { role: "user" as const, content: "What is QPC1?", timestamp: Date.now() },
    ];
    expect(extractLastUserText(messages)).toBe("What is QPC1?");
  });

  it("extractLastUserText should return text from array content", () => {
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "Hello world" }],
        timestamp: Date.now(),
      },
    ];
    expect(extractLastUserText(messages)).toBe("Hello world");
  });

  it("extractLastUserText should return null for non-user last message", () => {
    const messages = [
      { role: "user" as const, content: "Hello", timestamp: Date.now() },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Hi" }],
        api: "anthropic-messages" as const,
        provider: "anthropic",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      },
    ];
    expect(extractLastUserText(messages)).toBeNull();
  });

  it("extractLastUserText should return null for empty messages", () => {
    expect(extractLastUserText([])).toBeNull();
  });

  it("formatRecalledMemories should format results", () => {
    const results = [
      { file: "knowledge.md", category: "knowledge", timestamp: "2026-02-11T10:00:00", tags: ["QPC1"], content: "QPC1 pinch-off is -1.2V" },
    ];
    const formatted = formatRecalledMemories(results);
    expect(formatted).toContain("<recalled-memories>");
    expect(formatted).toContain("</recalled-memories>");
    expect(formatted).toContain("[knowledge]");
    expect(formatted).toContain("QPC1 pinch-off is -1.2V");
    expect(formatted).toContain("tags: QPC1");
  });

  it("transform should inject recalled memories into user message", async () => {
    memoryManager.save("knowledge", "QPC1 pinch-off voltage is -1.2V", ["QPC1", "pinch-off"]);

    const transform = createAutoRecallTransform(memoryManager, { enabled: true, limit: 3 });
    const messages = [
      { role: "user" as const, content: "What is the QPC1 pinch-off?", timestamp: Date.now() },
    ];

    const result = await transform(messages);

    // Original messages should not be mutated
    expect((messages[0] as any).content).toBe("What is the QPC1 pinch-off?");

    // Augmented message should contain recalled memories
    const augmentedContent = (result[result.length - 1] as any).content;
    expect(augmentedContent).toContain("<recalled-memories>");
    expect(augmentedContent).toContain("QPC1 pinch-off voltage is -1.2V");
    expect(augmentedContent).toContain("What is the QPC1 pinch-off?");
  });

  it("transform should not inject when no results found", async () => {
    const transform = createAutoRecallTransform(memoryManager, { enabled: true, limit: 3 });
    const messages = [
      { role: "user" as const, content: "nonexistent_xyz_12345", timestamp: Date.now() },
    ];

    const result = await transform(messages);
    expect(result).toBe(messages); // Same reference — no modification
  });

  it("transform should skip when last message is not user", async () => {
    memoryManager.save("knowledge", "Some data");

    const transform = createAutoRecallTransform(memoryManager, { enabled: true, limit: 3 });
    const messages = [
      { role: "user" as const, content: "Hello", timestamp: Date.now() },
      {
        role: "toolResult" as const,
        toolCallId: "tc1",
        toolName: "test",
        content: [{ type: "text" as const, text: "result" }],
        isError: false,
        timestamp: Date.now(),
      },
    ];

    const result = await transform(messages);
    expect(result).toBe(messages); // Same reference — no modification
  });

  it("transform should be no-op when disabled", async () => {
    memoryManager.save("knowledge", "QPC1 pinch-off voltage is -1.2V", ["QPC1"]);

    const transform = createAutoRecallTransform(memoryManager, { enabled: false, limit: 3 });
    const messages = [
      { role: "user" as const, content: "What is QPC1?", timestamp: Date.now() },
    ];

    const result = await transform(messages);
    expect(result).toBe(messages);
  });

  it("transform should respect limit", async () => {
    for (let i = 0; i < 5; i++) {
      memoryManager.save("knowledge", `Entry ${i} about voltage sweep`);
    }

    const transform = createAutoRecallTransform(memoryManager, { enabled: true, limit: 2 });
    const messages = [
      { role: "user" as const, content: "voltage sweep", timestamp: Date.now() },
    ];

    const result = await transform(messages);
    const content = (result[result.length - 1] as any).content as string;
    // Count [knowledge] occurrences — should be at most 2
    const matches = content.match(/\[knowledge\]/g) || [];
    expect(matches.length).toBeLessThanOrEqual(2);
  });
});

describe("config auto-recall", () => {
  it("resolveAutoRecallConfig should return defaults", () => {
    const config = { models: { providers: {} }, agent: { defaultModel: "test", workspace: "/tmp", thinkingLevel: "high" as const }, mcp: {} };
    const result = resolveAutoRecallConfig(config);
    expect(result.enabled).toBe(true);
    expect(result.limit).toBe(3);
  });

  it("resolveAutoRecallConfig should merge user overrides", () => {
    const config = {
      models: { providers: {} },
      agent: { defaultModel: "test", workspace: "/tmp", thinkingLevel: "high" as const },
      mcp: {},
      memory: { autoRecall: { enabled: false } },
    };
    const result = resolveAutoRecallConfig(config);
    expect(result.enabled).toBe(false);
    expect(result.limit).toBe(3); // default preserved
  });

  it("resolveAutoRecallConfig should allow custom limit", () => {
    const config = {
      models: { providers: {} },
      agent: { defaultModel: "test", workspace: "/tmp", thinkingLevel: "high" as const },
      mcp: {},
      memory: { autoRecall: { limit: 5 } },
    };
    const result = resolveAutoRecallConfig(config);
    expect(result.enabled).toBe(true); // default preserved
    expect(result.limit).toBe(5);
  });
});

describe("workspace integrity", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-integrity-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns healthy when all expected files exist and are non-empty", () => {
    for (const name of EXPECTED_WORKSPACE_FILES) {
      writeFileSync(join(tmpDir, name), `# ${name}\nContent here.\n`);
    }
    const result = checkWorkspaceIntegrity(tmpDir);
    expect(result.healthy).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.empty).toEqual([]);
  });

  it("reports missing file", () => {
    // Write all except SAFETY.md
    for (const name of EXPECTED_WORKSPACE_FILES) {
      if (name !== "SAFETY.md") {
        writeFileSync(join(tmpDir, name), `# ${name}\n`);
      }
    }
    const result = checkWorkspaceIntegrity(tmpDir);
    expect(result.healthy).toBe(false);
    expect(result.missing).toEqual(["SAFETY.md"]);
    expect(result.empty).toEqual([]);
  });

  it("reports empty file", () => {
    for (const name of EXPECTED_WORKSPACE_FILES) {
      if (name === "TOOLS.md") {
        writeFileSync(join(tmpDir, name), ""); // empty
      } else {
        writeFileSync(join(tmpDir, name), `# ${name}\n`);
      }
    }
    const result = checkWorkspaceIntegrity(tmpDir);
    expect(result.healthy).toBe(false);
    expect(result.missing).toEqual([]);
    expect(result.empty).toEqual(["TOOLS.md"]);
  });
});

describe("PlanManager", () => {
  let tmpDir: string;
  let planManager: PlanManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-plan-test-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("starts not in plan mode", () => {
    expect(planManager.inPlanMode).toBe(false);
    expect(planManager.currentPlan).toBeNull();
  });

  it("enterPlanMode creates a plan and sets state", () => {
    const plan = planManager.enterPlanMode("Characterize QPC1 pinch-off");
    expect(planManager.inPlanMode).toBe(true);
    expect(plan.id).toMatch(/^plan-/);
    expect(plan.task).toBe("Characterize QPC1 pinch-off");
    expect(plan.status).toBe("active");
    expect(plan.filePath).toContain("plans/");
  });

  it("enterPlanMode creates plan file on disk", () => {
    const plan = planManager.enterPlanMode("Test task");
    const { existsSync, readFileSync } = require("fs");
    expect(existsSync(plan.filePath)).toBe(true);
    const content = readFileSync(plan.filePath, "utf-8");
    expect(content).toContain("Test task");
  });

  it("exitPlanMode with approved=true sets approved status", () => {
    planManager.enterPlanMode("Test task");
    const plan = planManager.exitPlanMode(true);
    expect(plan).not.toBeNull();
    expect(plan!.status).toBe("approved");
    expect(planManager.inPlanMode).toBe(false);
  });

  it("exitPlanMode with approved=false sets abandoned status", () => {
    planManager.enterPlanMode("Test task");
    const plan = planManager.exitPlanMode(false);
    expect(plan!.status).toBe("abandoned");
    expect(planManager.inPlanMode).toBe(false);
  });

  it("exitPlanMode returns null when not in plan mode", () => {
    expect(planManager.exitPlanMode()).toBeNull();
  });

  it("emits plan_mode_entered and plan_mode_exited events", () => {
    const events: string[] = [];
    planManager.subscribe((e) => events.push(e.type));
    planManager.enterPlanMode("Task");
    planManager.exitPlanMode();
    expect(events).toEqual(["plan_mode_entered", "plan_mode_exited"]);
  });

  it("writePlanContent updates the plan file", () => {
    const plan = planManager.enterPlanMode("Task");
    planManager.writePlanContent("# Custom Plan\n\nStep 1: Do something");
    const content = planManager.readPlanFile();
    expect(content).toBe("# Custom Plan\n\nStep 1: Do something");
  });
});

describe("plan mode sandbox", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  const cwd = "/tmp/test-cwd";

  // Minimal mock AgentTool for write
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

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-sandbox-test-"));
    planManager = new PlanManager(tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("write tool passes through when not in plan mode", async () => {
    const wrapped = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);
    const result = await wrapped.execute("tc1", { path: "/some/file.txt", content: "hello" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.ok).toBe(true);
  });

  it("write tool blocks writes outside plans dir during plan mode", async () => {
    planManager.enterPlanMode("Test task");
    const wrapped = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);
    const result = await wrapped.execute("tc1", { path: "/some/file.txt", content: "hello" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.error).toBe("plan_mode_restricted");
    expect(data.message).toContain("plan mode");
  });

  it("write tool allows writes inside plans dir during plan mode", async () => {
    const plan = planManager.enterPlanMode("Test task");
    const wrapped = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);
    const result = await wrapped.execute("tc1", { path: plan.filePath, content: "updated plan" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.ok).toBe(true);
  });

  it("edit tool blocks edits outside plans dir during plan mode", async () => {
    planManager.enterPlanMode("Test task");
    const wrapped = wrapEditForPlanMode(mockTool("edit"), planManager, cwd);
    const result = await wrapped.execute("tc1", { path: "/src/main.ts", oldText: "a", newText: "b" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.error).toBe("plan_mode_restricted");
  });

  it("edit tool allows edits inside plans dir during plan mode", async () => {
    const plan = planManager.enterPlanMode("Test task");
    const wrapped = wrapEditForPlanMode(mockTool("edit"), planManager, cwd);
    const result = await wrapped.execute("tc1", { path: plan.filePath, oldText: "a", newText: "b" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.ok).toBe(true);
  });

  it("bash tool is fully blocked during plan mode", async () => {
    planManager.enterPlanMode("Test task");
    const wrapped = wrapBashForPlanMode(mockTool("bash"), planManager);
    const result = await wrapped.execute("tc1", { command: "ls -la" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.error).toBe("plan_mode_restricted");
    expect(data.message).toContain("Bash is not available");
  });

  it("bash tool passes through when not in plan mode", async () => {
    const wrapped = wrapBashForPlanMode(mockTool("bash"), planManager);
    const result = await wrapped.execute("tc1", { command: "ls -la" });
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.ok).toBe(true);
  });

  it("sandbox is released after exitPlanMode", async () => {
    planManager.enterPlanMode("Test task");
    const wrappedWrite = wrapWriteForPlanMode(mockTool("write"), planManager, cwd);
    const wrappedBash = wrapBashForPlanMode(mockTool("bash"), planManager);

    // Blocked during plan mode
    let r = await wrappedWrite.execute("tc1", { path: "/src/file.ts", content: "x" });
    expect(JSON.parse((r.content[0] as any).text).error).toBe("plan_mode_restricted");

    // Exit plan mode
    planManager.exitPlanMode(true);

    // Now both should pass through
    r = await wrappedWrite.execute("tc2", { path: "/src/file.ts", content: "x" });
    expect(JSON.parse((r.content[0] as any).text).ok).toBe(true);

    r = await wrappedBash.execute("tc3", { command: "echo hi" });
    expect(JSON.parse((r.content[0] as any).text).ok).toBe(true);
  });
});

// TODO: remove in Task 11 — old enter_plan_mode/exit_plan_mode tools deleted in Task 5.
describe.skip("plan tools", () => {
  let tmpDir: string;
  let planManager: PlanManager;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-plan-tools-test-"));
    cpSync(WORKSPACE_DIR, tmpDir, { recursive: true });
    planManager = new PlanManager(tmpDir);
    memoryManager = new MemoryManager(`${tmpDir}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("createCustomTools includes plan tools when planManager provided", () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const names = tools.map((t) => t.name);
    expect(names).toContain("enter_plan_mode");
    expect(names).toContain("exit_plan_mode");
  });

  it("createCustomTools omits plan tools when no planManager", () => {
    const tools = createCustomTools(null, memoryManager);
    const names = tools.map((t) => t.name);
    expect(names).not.toContain("enter_plan_mode");
    expect(names).not.toContain("exit_plan_mode");
  });

  it("enter_plan_mode tool creates plan and returns instructions", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const enterTool = tools.find((t) => t.name === "enter_plan_mode")!;

    const result = await enterTool.execute(
      "tc1",
      { task: "Characterize QPC1" },
      undefined, undefined, undefined as any,
    );
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.status).toBe("plan_mode_active");
    expect(data.plan_id).toMatch(/^plan-/);
    expect(data.instructions).toContain("plan mode");
    expect(planManager.inPlanMode).toBe(true);
  });

  it("enter_plan_mode returns already_in_plan_mode if called twice", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const enterTool = tools.find((t) => t.name === "enter_plan_mode")!;

    await enterTool.execute("tc1", { task: "Task 1" }, undefined, undefined, undefined as any);
    const result = await enterTool.execute("tc2", { task: "Task 2" }, undefined, undefined, undefined as any);
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.status).toBe("already_in_plan_mode");
  });

  it("exit_plan_mode tool exits plan mode", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const enterTool = tools.find((t) => t.name === "enter_plan_mode")!;
    const exitTool = tools.find((t) => t.name === "exit_plan_mode")!;

    await enterTool.execute("tc1", { task: "Task" }, undefined, undefined, undefined as any);
    const result = await exitTool.execute("tc2", { approved: true }, undefined, undefined, undefined as any);
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.status).toBe("plan_approved");
    expect(planManager.inPlanMode).toBe(false);
  });

  it("exit_plan_mode returns not_in_plan_mode when not active", async () => {
    const tools = createCustomTools(null, memoryManager, undefined, planManager);
    const exitTool = tools.find((t) => t.name === "exit_plan_mode")!;

    const result = await exitTool.execute("tc1", {}, undefined, undefined, undefined as any);
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.status).toBe("not_in_plan_mode");
  });

  it("createBaseToolsOverride applies sandbox wrappers with planManager", () => {
    const tools = createBaseToolsOverride("/tmp/test", undefined, planManager);
    expect(Object.keys(tools)).toEqual(["read", "bash", "edit", "write"]);
    // All tools should still have execute functions
    for (const tool of Object.values(tools)) {
      expect(typeof tool.execute).toBe("function");
    }
  });
});
