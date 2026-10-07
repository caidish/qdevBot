/**
 * Tests for qdevBot agent core functionality.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  parseModelRef, getQdevBotDir, removeUserDir,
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
  buildStandaloneSystemPrompt,
  PromptMode,
} from "../src/prompts/index.js";
import { createBaseToolsOverride, createCustomTools, createStandaloneTools, SnapshotMap } from "../src/tools/index.js";
import { resolveToolsConfig } from "../src/config.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";
import { MemoryManager } from "../src/memory/index.js";
import { BackgroundTaskManager } from "../src/background/manager.js";
import { BackgroundSignal } from "../src/background/signal.js";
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
  it("should return default config when no config file exists", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "qdevbot-config-default-"));
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = isolatedHome;
      vi.resetModules();
      const isolatedConfig = await import("../src/config.js");
      const config = isolatedConfig.loadConfig();
      expect(config).toBeDefined();
      expect(config.agent).toBeDefined();
      expect(config.agent.thinkingLevel).toBe("high");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      vi.resetModules();
      rmSync(isolatedHome, { recursive: true, force: true });
    }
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

  it("should load physicist numerical extraction guidance", () => {
    const skills = loadSkills(WORKSPACE_DIR);
    const physicist = skills.find((s) => s.name === "skill:physicist");

    expect(physicist?.content).toContain("# Numerical Extraction");
    expect(physicist?.content).toContain("abs(dY/dX)");
    expect(physicist?.content).toContain("selected_perm_*");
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
  it("does not advertise station onboarding in the full system prompt", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash", "write", "patch", "instrmcp", "safety_check", "memory_save", "memory_search"],
      mcpToolNames: ["qcodes_instrument_info", "notebook_add_cell"],
    });
    expect(prompt).not.toContain("station_onboard");
  });

  it("builds a standalone prompt without full-agent or Desktop capabilities", () => {
    const prompt = buildStandaloneSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["instrmcp", "station_onboard", "safety_check"],
      mcpToolNames: ["qcodes_instrument_info", "notebook_add_cell"],
    });

    expect(prompt).toContain("# qdevBot Main");
    expect(prompt).toContain("standalone qdevBot laboratory agent");
    expect(prompt).toContain("one visible Notebook cell");
    expect(prompt).not.toContain("Live Measurement Dashboard");
    expect(prompt).not.toContain("memory_save");
    expect(prompt).not.toContain("delegate");
  });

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
    expect(prompt).toContain("Do not narrate routine tool calls");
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

  it("keeps ordinary measurements visible in the Experiment notebook", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: [
        "notebook_add_cell",
        "notebook_execute_active_cell",
        "notebook_execute_code",
      ],
    });

    expect(prompt).toContain("Keep every measurement visible and reproducible");
    expect(prompt).toContain("add the complete code with `notebook_add_cell`");
    expect(prompt).toContain("execute that new cell with `notebook_execute_active_cell`");
    expect(prompt).toContain("Do not use `notebook_execute_code` as the normal execution path");
    expect(prompt).toContain("Only after two consecutive notebook frontend calls");
    expect(prompt).toContain("Do not load an unrelated historical database");
    expect(prompt).toContain("Never report commanded setpoints as measured readbacks");
    expect(prompt).toContain("call each readable parameter after every set operation");
    expect(prompt).toContain("A declined Notebook consent rejects only that proposed execution");
    expect(prompt).toContain("rewrite the cell to satisfy the corrected measurement goal and request consent again");
    expect(prompt).toContain("ask at most one clarification round");
    expect(prompt).toContain("do not demand an unrelated response channel");
    expect(prompt).toContain("proceed to the visible Notebook cell and consent request");
    expect(prompt).toContain("fresh readbacks of the controlled parameters themselves");
    expect(prompt).toContain("Do not search for MeasureIt, SimulSweep, resource templates");
    expect(prompt).toContain("Put final-state restoration and verification in `finally`");
    expect(prompt).toContain("call `ensure_qt()` in the same visible notebook cell");
    expect(prompt).toContain("monitor it with bounded `measureit_get_status` calls");
    expect(prompt).toContain("Desktop does not expose `measureit_wait_for_sweep`");
    expect(prompt).toContain("Keep ordinary diagnostics visible too");
    expect(prompt).toContain("do not search repeatedly for `qcodes_set_parameter`");
    expect(prompt).toContain("Never use `time.sleep()`");
    expect(prompt).toContain("use `load_by_id(run_id)` without a `path` keyword");
    expect(prompt).toContain("conservative shared interior setpoint");
    expect(prompt).toContain("resolved virtual safety provider");
    expect(prompt).toContain("execute it directly instead of delegating a planning subtask");
  });

  it("teaches only Desktop control Sessions to publish live Dashboard data", () => {
    const desktopControlPrompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: ["notebook_add_cell", "notebook_execute_active_cell"],
      desktopObservability: true,
    });
    const ordinaryPrompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: ["notebook_add_cell", "notebook_execute_active_cell"],
    });

    expect(desktopControlPrompt).toContain("### Live Measurement Dashboard");
    expect(desktopControlPrompt).toContain("`qdevbot_publish_observability(payload)`");
    expect(desktopControlPrompt).toContain("`qdevbot_publish_observability({\"measurements\": [measurement], \"outputs\": outputs})`");
    expect(desktopControlPrompt).toContain("Never pass a measurement object directly");
    expect(desktopControlPrompt).toContain("separate top-level array");
    expect(desktopControlPrompt).toContain("let the user describe the physics only");
    expect(desktopControlPrompt).toContain("never ask them for measurement IDs, source IDs, or channel strings");
    expect(desktopControlPrompt).toContain("finite row-major values");
    expect(desktopControlPrompt).toContain("The only valid statuses are `queued`, `running`, `completed`, `failed`, and `aborted`");
    expect(desktopControlPrompt).toContain("never publish `error`");
    expect(desktopControlPrompt).toContain("`experiment_data_dir = Path(qdevbot_database_path).resolve().parent`");
    expect(desktopControlPrompt).toContain("`project_root = Path(qdevbot_database_path).resolve().parents[2]`");
    expect(desktopControlPrompt).toContain("do not invent `qdevbot_project_root` or `qdevbot_experiment_id` globals");
    expect(desktopControlPrompt).toContain("Valid `sourceKind` values are `measureit`, `qdevbot`, and `instrmcp`");
    expect(desktopControlPrompt).toContain("use `qdevbot` for a CSV");
    expect(ordinaryPrompt).not.toContain("### Live Measurement Dashboard");
    expect(ordinaryPrompt).not.toContain("qdevbot_publish_observability");
  });

  it("preloads station inventory and core MCP tool schemas", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: WORKSPACE_DIR,
      activeTools: ["read", "bash"],
      mcpToolNames: [
        "qcodes_instrument_info",
        "measureit_sweep1d",
        "database_list_experiments",
        "notebook_run_cell",
      ],
      mcpToolSchemas: [
        {
          name: "qcodes_instrument_info",
          description: "Get instrument info",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
          },
        },
        {
          name: "measureit_sweep1d",
          description: "Run 1D sweep measurement",
          inputSchema: {
            type: "object",
            properties: {
              sweep_param: { type: "string" },
              start: { type: "number" },
              stop: { type: "number" },
            },
          },
        },
        {
          name: "notebook_run_cell",
          description: "Run a notebook cell",
          inputSchema: { type: "object" },
        },
      ],
      mcpInstrumentInventory: [
        {
          name: "dac1",
          type: "MockDAC",
          parameters: ["ch01.voltage", "ch02.voltage"],
        },
      ],
    });

    expect(prompt).toContain("### Station Instruments");
    expect(prompt).toContain("`dac1` (MockDAC): `ch01.voltage`, `ch02.voltage`");
    expect(prompt).toContain("### Preloaded Core Tools");
    expect(prompt).toContain("#### `measureit_sweep1d`");
    expect(prompt).toContain('"sweep_param"');
    expect(prompt).toContain("Core tools loaded without schemas: `database_list_experiments`");
    expect(prompt).not.toContain("#### `notebook_run_cell`");
    expect(prompt).not.toContain("Always search for tools before calling");
    expect(prompt).toContain("Use `search`/`describe` for long-tail tools");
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
  const toolsConfig = resolveToolsConfig({} as any);

  beforeEach(() => {
    tmpWorkspace = mkdtempSync(join(tmpdir(), "qdevbot-test-ws-"));
    cpSync(WORKSPACE_DIR, tmpWorkspace, { recursive: true });
    memoryManager = new MemoryManager(`${tmpWorkspace}/memory`);
  });

  afterEach(() => {
    memoryManager.close();
    rmSync(tmpWorkspace, { recursive: true, force: true });
  });

  it("should create base tools override with 3 tools", () => {
    const tools = createBaseToolsOverride("/tmp/test", toolsConfig, DEFAULT_HOOKS);
    expect(Object.keys(tools)).toEqual(["read", "bash", "write"]);

    // Each should be an AgentTool with execute function
    for (const [name, tool] of Object.entries(tools)) {
      expect(tool.name).toBe(name);
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("passes the configured bash shell path to the main agent tool", async () => {
    const missingShell = join(tmpWorkspace, "missing-bash");
    const configuredTools = resolveToolsConfig({
      tools: { bash: { shellPath: missingShell } },
    } as QdevBotConfig);
    const bash = createBaseToolsOverride(tmpWorkspace, configuredTools, DEFAULT_HOOKS).bash;

    const result = await bash.execute("configured-shell", { command: "true" });

    expect(result.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining(`Custom shell path not found: ${missingShell}`),
      }),
    ]);
  });

  it("should create custom tools with explicit MemoryManager", () => {
    const tools = createCustomTools("/tmp/test", toolsConfig, DEFAULT_HOOKS, new SnapshotMap(), null, memoryManager);
    expect(tools.length).toBe(9);

    const names = tools.map((t) => t.name);
    expect(names).toContain("patch");
    expect(names).toContain("multi_patch");
    expect(names).toContain("fs_search");
    expect(names).toContain("find_files");
    expect(names).toContain("instrmcp");
    expect(names).toContain("safety_check");
    expect(names).toContain("measurement_plan");
    expect(names).toContain("memory_save");
    expect(names).toContain("memory_search");
    expect(names).not.toContain("station_onboard");
  });

  it("creates exactly the three standalone tools", () => {
    expect(createStandaloneTools(null).map((tool) => tool.name)).toEqual([
      "instrmcp",
      "station_onboard",
      "safety_check",
    ]);
  });

  it("moves a long-running delegate to the background", async () => {
    const manager = new BackgroundTaskManager();
    const signal = new BackgroundSignal();
    const orchestrator = {
      runMany: vi.fn(async () => new Promise<never>(() => {})),
    };
    const roles = new Map([["scout", {
      role: "scout",
      label: "Scout",
      workspaceFiles: [],
      baseTools: [],
      customTools: [],
      mcpAccess: "shared-readonly",
      maxTurns: 1,
      maxTokens: 1,
      promptBody: "Inspect the station.",
    }]]) as any;
    const tools = createCustomTools(
      "/tmp/test",
      toolsConfig,
      DEFAULT_HOOKS,
      new SnapshotMap(),
      null,
      memoryManager,
      null,
      {
        manager,
        signal,
        instrMcpTimeoutMs: 60_000,
        bashTimeoutMs: 120_000,
        delegateTimeoutMs: 5,
        enabled: true,
      },
      orchestrator as any,
      roles,
    );

    const delegate = tools.find((tool) => tool.name === "delegate")!;
    const result = await delegate.execute(
      "delegate-1",
      { tasks: [{ role: "scout", task: "Inspect the station." }] },
      undefined,
      undefined,
      undefined as any,
    );

    expect(JSON.parse((result.content[0] as any).text)).toMatchObject({
      backgrounded: true,
      taskId: "bg-001",
    });
    expect(manager.get("bg-001")).toMatchObject({
      toolName: "delegate",
      status: "running",
      triggerReason: "timeout",
    });
  });

  it("omits the InstrMCP proxy entirely when Desktop instrument access is disabled", () => {
    const tools = createCustomTools(
      "/tmp/test",
      toolsConfig,
      DEFAULT_HOOKS,
      new SnapshotMap(),
      null,
      memoryManager,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );

    expect(tools.map((tool) => tool.name)).not.toContain("instrmcp");
  });

  it("safety_check should pass valid parameters", async () => {
    const tools = createCustomTools("/tmp/test", toolsConfig, DEFAULT_HOOKS, new SnapshotMap(), null, memoryManager);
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
    const tools = createCustomTools("/tmp/test", toolsConfig, DEFAULT_HOOKS, new SnapshotMap(), null, memoryManager);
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
    const tools = createCustomTools("/tmp/test", toolsConfig, DEFAULT_HOOKS, new SnapshotMap(), null, memoryManager);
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
    const tools = createCustomTools("/tmp/test", toolsConfig, DEFAULT_HOOKS, new SnapshotMap(), null, memoryManager);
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
    const tools = createCustomTools("/tmp/test", toolsConfig, DEFAULT_HOOKS, new SnapshotMap(), null, memoryManager);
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

  it("reports the complete message list only when the Agent run ends", async () => {
    const { subscribeToSession } = await import("../src/events.js");
    let listener: ((event: any) => void) | undefined;
    const session = {
      subscribe(callback: (event: any) => void) {
        listener = callback;
        return () => {};
      },
    };
    const ended: unknown[][] = [];
    subscribeToSession(session as any, { onAgentEnd: (messages) => ended.push(messages) });

    listener?.({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
    expect(ended).toEqual([]);

    const messages = [{ role: "assistant", content: [{ type: "text", text: "done" }] }];
    listener?.({ type: "agent_end", messages });
    expect(ended).toEqual([messages]);
  });

  it("forwards completed messages to subscribers", async () => {
    const { subscribeToSession } = await import("../src/events.js");
    let listener: ((event: any) => void) | undefined;
    const session = {
      subscribe: (fn: (event: any) => void) => {
        listener = fn;
        return () => {};
      },
    };
    const message = { role: "assistant", content: [{ type: "text", text: "intermediate output" }] };
    const seen: unknown[] = [];

    subscribeToSession(session as any, {
      onMessageEnd: (msg) => seen.push(msg),
    });

    listener?.({ type: "message_end", message });
    expect(seen).toEqual([message]);
  });

  it("forwards the authoritative final message when a turn ends", async () => {
    const { subscribeToSession } = await import("../src/events.js");
    let listener: ((event: any) => void) | undefined;
    const session = {
      subscribe: (fn: (event: any) => void) => {
        listener = fn;
        return () => {};
      },
    };
    const message = { role: "assistant", content: [{ type: "text", text: "final answer" }] };
    const seen: unknown[] = [];

    subscribeToSession(session as any, { onTurnEnd: (completed) => seen.push(completed) });
    listener?.({ type: "turn_end", message, toolResults: [] });

    expect(seen).toEqual([message]);
  });

  it("forwards thinking found only in a completed assistant message", async () => {
    const { subscribeToSession } = await import("../src/events.js");
    let listener: ((event: any) => void) | undefined;
    const session = {
      subscribe: (fn: (event: any) => void) => {
        listener = fn;
        return () => {};
      },
    };
    const seen: string[] = [];
    subscribeToSession(session as any, { onThinkingDelta: (text) => seen.push(text) });

    listener?.({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "final-only thinking" }] },
    });

    expect(seen).toEqual(["final-only thinking"]);
  });

  it("does not duplicate thinking already delivered as deltas", async () => {
    const { subscribeToSession } = await import("../src/events.js");
    let listener: ((event: any) => void) | undefined;
    const session = {
      subscribe: (fn: (event: any) => void) => {
        listener = fn;
        return () => {};
      },
    };
    const seen: string[] = [];
    subscribeToSession(session as any, { onThinkingDelta: (text) => seen.push(text) });

    listener?.({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "streamed" },
    });
    listener?.({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "streamed and final" }] },
    });

    expect(seen).toEqual(["streamed", " and final"]);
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

  it("reports only real memory categories and their latest filesystem update", () => {
    expect(memoryManager.status()).toEqual({ categories: [], updatedAt: undefined });
    memoryManager.save("knowledge", "Known device fact");
    memoryManager.save("log", "Measurement observation");

    const status = memoryManager.status();
    expect(status.categories).toEqual(["knowledge", "log"]);
    expect(status.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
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
