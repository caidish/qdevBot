/**
 * Comprehensive E2E tests for the qdevBot subagent system.
 *
 * Part 1: Model Resolution — exposes the bug where SubagentRunner uses
 *         modelRegistry.find(provider, modelId) directly instead of the
 *         parent's resolveModelFromConfig() 5-step fallback.
 * Part 2: Tool Availability Per Role — verifies correct tool scoping.
 * Part 3: Behavior Boundaries — verifies enforcement of role restrictions.
 * Part 4: Full Pipeline — delegate tool → SubagentRunner → submit_result → parent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORKSPACE_DIR = resolve(__dirname, "..", "workspace");

// ── SDK Mocks ──────────────────────────────────────────────────────────

const mockPrompt = vi.fn<any>().mockResolvedValue(undefined);
const mockSubscribe = vi.fn();
const mockGetContextUsage = vi.fn(() => ({ tokens: 5000, contextWindow: 200000, percent: 3 }));
const mockSessionDispose = vi.fn();
const mockSetAutoCompaction = vi.fn();
const mockReload = vi.fn().mockResolvedValue(undefined);

vi.mock("@earendil-works/pi-agent-core", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-agent-core")>("@earendil-works/pi-agent-core");
  return {
    ...actual,
    Agent: vi.fn().mockImplementation(function MockAgent(opts: any) {
      return {
        // Expose the opts so tests can inspect what model was passed
        _opts: opts,
      };
    }),
  };
});

vi.mock("@earendil-works/pi-coding-agent", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>("@earendil-works/pi-coding-agent");
  return {
    ...actual,
    AgentSession: vi.fn().mockImplementation(function MockAgentSession(opts: any) {
      return {
        setAutoCompactionEnabled: mockSetAutoCompaction,
        subscribe: mockSubscribe,
        prompt: mockPrompt,
        getContextUsage: mockGetContextUsage,
        dispose: mockSessionDispose,
        _opts: opts,
      };
    }),
    SessionManager: {
      ...actual.SessionManager,
      inMemory: vi.fn().mockReturnValue({}),
    },
    SettingsManager: {
      ...actual.SettingsManager,
      inMemory: vi.fn().mockReturnValue({}),
    },
    DefaultResourceLoader: vi.fn().mockImplementation(function MockDefaultResourceLoader() {
      return { reload: mockReload };
    }),
  };
});

// ── Real imports (after vi.mock) ────────────────────────────────────────

import { SubagentRunner, type SubagentRunnerDeps } from "../src/subagent/runner.js";
import { KNOWN_DEFAULT_ROLES, resolveRoleConfig } from "../src/subagent/role-registry.js";
const DEFAULT_ROLES = KNOWN_DEFAULT_ROLES;
import { createSubagentTools, type ToolFactoryDeps } from "../src/subagent/tool-factory.js";
import { buildSubagentPrompt, buildTaskMessage } from "../src/subagent/prompt-builder.js";
import { createDelegateTool } from "../src/tools/delegate.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";
import { createSubmitResultTool, type SubmitResultPayload } from "../src/tools/submit-result.js";
import { parseModelRef, resolveToolsConfig, type QdevBotConfig, type ProviderConfig } from "../src/config.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";
import { MemoryManager } from "../src/memory/index.js";
import type { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import type { ToolAnnotations } from "../src/mcp/types.js";
import type { SubagentRole, RoleConfig } from "../src/subagent/types.js";
import { Agent } from "@earendil-works/pi-agent-core";
import { AgentSession } from "@earendil-works/pi-coding-agent";

// ── Shared Helpers ──────────────────────────────────────────────────────

function parseResult(result: any): any {
  return JSON.parse(result.content[0].text);
}

/** Create a mock InstrMCPAdapter with configurable annotations and call results. */
function createMockAdapter(
  tools: Array<{ name: string; annotations?: ToolAnnotations }> = [],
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
    disconnect: vi.fn().mockResolvedValue(undefined),
  } as unknown as InstrMCPAdapter;
}

/** Create a minimal mock roles map for use with createDelegateTool. */
function createMockRoles(...roleNames: string[]): Map<string, RoleConfig> {
  const roles = new Map<string, RoleConfig>();
  for (const name of roleNames) {
    roles.set(name, {
      role: name,
      label: name,
      workspaceFiles: [],
      baseTools: ["read"],
      customTools: ["instrmcp", "submit_result"],
      mcpAccess: "shared-readonly",
      maxTurns: 10,
      maxTokens: 50000,
      promptBody: `${name} role.`,
    });
  }
  return roles;
}

/** Simulates the user's real config: provider is "custom-anthropic", model is "anthropic/claude-sonnet-4-5". */
function customAnthropicProviderConfig(): ProviderConfig {
  return {
    baseUrl: "https://custom-anthropic.example.com/v1",
    apiKey: "custom-key-12345",
    api: "anthropic",
    models: [
      {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        contextWindow: 200000,
        maxTokens: 16384,
      },
    ],
  };
}

/** Config that mimics the user's real setup with custom-anthropic provider. */
function customAnthropicConfig(overrides?: Partial<QdevBotConfig>): QdevBotConfig {
  return {
    models: {
      providers: {
        "custom-anthropic": customAnthropicProviderConfig(),
      },
    },
    agent: {
      defaultModel: "anthropic/claude-sonnet-4-5",
      workspace: "/tmp",
      thinkingLevel: "high",
    },
    mcp: {},
    ...overrides,
  };
}

/**
 * A ModelRegistry mock that simulates the real Pi-Agent SDK ModelRegistry behavior:
 * - find("anthropic", "claude-sonnet-4-5") → null (no built-in provider named "anthropic" with that exact model)
 * - find("custom-anthropic", "claude-sonnet-4-5") → { id, name, ... }
 *
 * This replicates the actual bug: the user's config has provider "custom-anthropic",
 * but defaultModel is "anthropic/claude-sonnet-4-5", so parseModelRef yields
 * provider="anthropic", modelId="claude-sonnet-4-5". Only "custom-anthropic" has the model registered.
 */
function createRealisticModelRegistry() {
  const registeredModels = new Map<string, any>();
  // Only the custom-anthropic provider is registered (as it would be after config is loaded)
  registeredModels.set("custom-anthropic/claude-sonnet-4-5", {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    provider: "custom-anthropic",
  });

  return {
    find: vi.fn((provider: string, modelId: string) => {
      const key = `${provider}/${modelId}`;
      return registeredModels.get(key) ?? null;
    }),
    list: vi.fn(() => [...registeredModels.values()]),
    _registeredModels: registeredModels,
  };
}

/** Create SubagentRunner deps with realistic custom-anthropic config. */
function createRunnerDepsWithCustomProvider(overrides: Partial<SubagentRunnerDeps> = {}): {
  deps: SubagentRunnerDeps;
  tmpDir: string;
  logDir: string;
  memoryManager: MemoryManager;
} {
  const tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-e2e-model-"));
  const logDir = join(tmpDir, "subagent-logs");
  const memoryDir = join(tmpDir, "memory");
  const memoryManager = new MemoryManager(memoryDir);

  const config = customAnthropicConfig();
  const mockModelRegistry = createRealisticModelRegistry();
  const mockAuthStorage = {};

  const deps: SubagentRunnerDeps = {
    config,
    subagentConfig: {
      enabled: true,
      logDir,
      maxLogFiles: 100,
      roles: {},
    },
    workspaceDir: WORKSPACE_DIR,
    parentAdapter: null,
    memoryManager,
    indexer: null,
    modelRegistry: mockModelRegistry as any,
    authStorage: mockAuthStorage as any,
    getApiKey: async (provider: string) => {
      if (provider === "custom-anthropic") return "custom-key-12345";
      return undefined; // No API key for "anthropic" — mimics real failure
    },
    ...overrides,
  };

  return { deps, tmpDir, logDir, memoryManager };
}

/** Create deps with normal anthropic config (no custom provider mismatch). */
function createRunnerDepsWithStandardProvider(overrides: Partial<SubagentRunnerDeps> = {}): {
  deps: SubagentRunnerDeps;
  tmpDir: string;
  logDir: string;
  memoryManager: MemoryManager;
} {
  const tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-e2e-std-"));
  const logDir = join(tmpDir, "subagent-logs");
  const memoryDir = join(tmpDir, "memory");
  const memoryManager = new MemoryManager(memoryDir);

  const mockModelRegistry = {
    find: vi.fn((provider: string, modelId: string) => {
      if (provider === "anthropic" && modelId === "claude-sonnet-4-5") {
        return { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" };
      }
      return null;
    }),
    list: vi.fn(() => []),
  };

  const config: QdevBotConfig = {
    models: { providers: {} },
    agent: { defaultModel: "anthropic/claude-sonnet-4-5", workspace: "/tmp", thinkingLevel: "high" },
    mcp: {},
  };

  const deps: SubagentRunnerDeps = {
    config,
    subagentConfig: { enabled: true, logDir, maxLogFiles: 100, roles: {} },
    workspaceDir: WORKSPACE_DIR,
    parentAdapter: null,
    memoryManager,
    indexer: null,
    modelRegistry: mockModelRegistry as any,
    authStorage: {} as any,
    getApiKey: async () => "mock-api-key",
    ...overrides,
  };

  return { deps, tmpDir, logDir, memoryManager };
}

// ═══════════════════════════════════════════════════════════════════════
// Part 1: Model Resolution Tests
// ═══════════════════════════════════════════════════════════════════════

describe("Part 1: Model Resolution in SubagentRunner", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrompt.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (memoryManager) memoryManager.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parseModelRef splits 'anthropic/claude-sonnet-4-5' correctly", () => {
    const { provider, modelId } = parseModelRef("anthropic/claude-sonnet-4-5");
    expect(provider).toBe("anthropic");
    expect(modelId).toBe("claude-sonnet-4-5");
  });

  it("parseModelRef splits 'custom-anthropic/claude-sonnet-4-5' correctly", () => {
    const { provider, modelId } = parseModelRef("custom-anthropic/claude-sonnet-4-5");
    expect(provider).toBe("custom-anthropic");
    expect(modelId).toBe("claude-sonnet-4-5");
  });

  it("parseModelRef defaults to 'anthropic' provider when no slash", () => {
    const { provider, modelId } = parseModelRef("claude-sonnet-4-5");
    expect(provider).toBe("anthropic");
    expect(modelId).toBe("claude-sonnet-4-5");
  });

  it("FIX VERIFIED: SubagentRunner resolves model correctly when provider is 'custom-anthropic' but defaultModel uses 'anthropic/' prefix", async () => {
    /**
     * Previously this was a bug: SubagentRunner used modelRegistry.find() directly
     * which failed for custom providers. Now it uses resolveModelFromConfig() which
     * falls back through config providers.
     *
     * Resolution chain:
     * 1. parseModelRef("anthropic/claude-sonnet-4-5") → { provider: "anthropic", modelId: "claude-sonnet-4-5" }
     * 2. resolveModelFromConfig step 1: no "anthropic" in config providers → skip
     * 3. resolveModelFromConfig step 2: try "custom-anthropic" → find("custom-anthropic", "claude-sonnet-4-5") → FOUND
     */
    const setup = createRunnerDepsWithCustomProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    await runner.run({ role: "scout", task: "List instruments" });

    // Check what model was passed to Agent constructor (inside initialState)
    const agentArgs = (Agent as any).mock.calls[0][0];
    const model = agentArgs.initialState.model;

    expect(model).toBeDefined();
    expect(model).not.toBeNull();
    expect(model).not.toBeUndefined();
    // The resolved model should come from "custom-anthropic" provider
    expect(model.id).toBe("claude-sonnet-4-5");
  });

  it("FIX VERIFIED: resolveModelFromConfig falls back through providers when exact match fails", async () => {
    const setup = createRunnerDepsWithCustomProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    await runner.run({ role: "scout", task: "List instruments" });

    const registry = setup.deps.modelRegistry as any;
    expect(registry.find).toHaveBeenCalled();

    // resolveModelFromConfig skips step 1 (no "anthropic" provider in config),
    // then step 2 tries each config provider: find("custom-anthropic", "claude-sonnet-4-5") → FOUND
    const calledWithCustom = registry.find.mock.calls.some(
      (call: any[]) => call[0] === "custom-anthropic" && call[1] === "claude-sonnet-4-5"
    );
    expect(calledWithCustom).toBe(true);

    // The model should have been resolved
    const agentArgs = (Agent as any).mock.calls[0][0];
    expect(agentArgs.initialState.model).toBeDefined();
    expect(agentArgs.initialState.model.id).toBe("claude-sonnet-4-5");
  });

  it("FIX VERIFIED: resolved model uses correct provider so getApiKey gets right provider", async () => {
    const setup = createRunnerDepsWithCustomProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    await runner.run({ role: "scout", task: "List instruments" });

    // The model should be resolved from "custom-anthropic" provider
    const agentArgs = (Agent as any).mock.calls[0][0];
    const model = agentArgs.initialState.model;
    expect(model).toBeDefined();
    expect(model).not.toBeNull();
    // The model's provider field should be "custom-anthropic" so getApiKey
    // is called correctly by the Pi-Agent SDK internals
    expect(model.provider).toBe("custom-anthropic");
  });

  it("standard config (no custom provider) resolves model correctly", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    await runner.run({ role: "scout", task: "List instruments" });

    const agentArgs = (Agent as any).mock.calls[0][0];
    // Standard case: resolveModelFromConfig step 5 falls back to find("anthropic", "claude-sonnet-4-5")
    // because there are no config providers, so steps 1-4 skip, step 5 does the direct lookup.
    const model = agentArgs.initialState.model;
    expect(model).toBeDefined();
    expect(model.id).toBe("claude-sonnet-4-5");
  });

  it("SubagentRunner uses role model override when provided", async () => {
    // If the role config specifies model: "custom-anthropic/claude-sonnet-4-5",
    // parseModelRef should yield provider="custom-anthropic", and find should work.
    const setup = createRunnerDepsWithCustomProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    await runner.run({
      role: "scout",
      task: "List instruments",
      roleOverrides: { model: "custom-anthropic/claude-sonnet-4-5" },
    });

    const agentArgs = (Agent as any).mock.calls[0][0];
    const registry = setup.deps.modelRegistry as any;

    // With explicit "custom-anthropic/..." prefix, parseModelRef yields the right provider
    const foundCustomCall = registry.find.mock.calls.some(
      (call: any[]) => call[0] === "custom-anthropic" && call[1] === "claude-sonnet-4-5"
    );
    expect(foundCustomCall).toBe(true);
    expect(agentArgs.initialState.model).toBeDefined();
    expect(agentArgs.initialState.model.id).toBe("claude-sonnet-4-5");
  });

  it("verifies parent resolveModelFromConfig would succeed where SubagentRunner fails", () => {
    /**
     * This test demonstrates the gap: the parent's resolveModelFromConfig tries
     * modelId in each config provider (step 2), but SubagentRunner only calls
     * modelRegistry.find(provider, modelId) once.
     */
    const registry = createRealisticModelRegistry();
    const config = customAnthropicConfig();

    // Step 1: Direct find (what SubagentRunner does) — FAILS
    const { provider, modelId } = parseModelRef(config.agent.defaultModel);
    const directResult = registry.find(provider, modelId);
    expect(directResult).toBeNull(); // SubagentRunner gets null

    // Step 2: Try modelId in each config provider (what parent does) — SUCCEEDS
    let fallbackResult: any = null;
    for (const providerName of Object.keys(config.models.providers)) {
      const m = registry.find(providerName, modelId);
      if (m) { fallbackResult = m; break; }
    }
    expect(fallbackResult).not.toBeNull(); // Parent succeeds
    expect(fallbackResult.id).toBe("claude-sonnet-4-5");
    expect(fallbackResult.provider).toBe("custom-anthropic");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Part 2: Tool Availability Per Role
// ═══════════════════════════════════════════════════════════════════════

describe("Part 2: Tool Availability Per Role", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-e2e-tools-"));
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

  // ── Scout ──

  describe("Scout role tools", () => {
    it("base tools: only 'read'", async () => {
      const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps());
      const baseNames = Object.keys(toolSet.baseToolsOverride);
      expect(baseNames).toEqual(["read"]);
    });

    it("custom tools include: instrmcp, memory_search, submit_result", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
      const customNames = toolSet.customTools.map((t) => t.name);
      expect(customNames).toContain("instrmcp");
      expect(customNames).toContain("memory_search");
      expect(customNames).toContain("submit_result");
    });

    it("does NOT have: bash, write, edit, delegate, memory_save, measurement_plan", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
      const allNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      const forbidden = ["bash", "write", "edit", "delegate", "memory_save", "measurement_plan"];
      for (const f of forbidden) {
        expect(allNames).not.toContain(f);
      }
    });

    it("instrmcp is read-only (description contains READ-ONLY)", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
      const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;
      expect(instrmcp.description).toContain("READ-ONLY");
    });
  });

  // ── Worker ──

  describe("Worker role tools", () => {
    it("base tools: read, bash, write", async () => {
      const toolSet = await createSubagentTools(DEFAULT_ROLES.worker, makeDeps());
      const baseNames = Object.keys(toolSet.baseToolsOverride).sort();
      expect(baseNames).toEqual(["bash", "read", "write"]);
    });

    it("custom tools include: instrmcp, safety_check, memory_search, submit_result", async () => {
      const toolSet = await createSubagentTools(DEFAULT_ROLES.worker, makeDeps());
      const customNames = toolSet.customTools.map((t) => t.name);
      expect(customNames).toContain("instrmcp");
      expect(customNames).toContain("safety_check");
      expect(customNames).toContain("memory_search");
      expect(customNames).toContain("submit_result");
    });

    it("does NOT have: edit, delegate, memory_save, measurement_plan", async () => {
      const toolSet = await createSubagentTools(DEFAULT_ROLES.worker, makeDeps());
      const allNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      const forbidden = ["edit", "delegate", "memory_save", "measurement_plan"];
      for (const f of forbidden) {
        expect(allNames).not.toContain(f);
      }
    });

    it("instrmcp is full read-write (no READ-ONLY tag)", async () => {
      // Worker with mcpConfig gets own adapter (own-readwrite)
      const toolSet = await createSubagentTools(DEFAULT_ROLES.worker, {
        ...makeDeps(),
        mcpConfig: { url: "http://mock:8123/mcp" },
      });
      const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp");
      expect(instrmcp).toBeDefined();
      // Worker's instrmcp should NOT say READ-ONLY
      expect(instrmcp!.description).not.toContain("READ-ONLY");
    });
  });

  // ── Analyst ──

  describe("Analyst role tools", () => {
    it("base tools: read, bash, write", async () => {
      const toolSet = await createSubagentTools(DEFAULT_ROLES.analyst, makeDeps());
      const baseNames = Object.keys(toolSet.baseToolsOverride).sort();
      expect(baseNames).toEqual(["bash", "read", "write"]);
    });

    it("custom tools include: patch, multi_patch, fs_search, find_files, instrmcp, safety_check, memory_search, submit_result", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.analyst, makeDeps(adapter));
      const customNames = toolSet.customTools.map((t) => t.name);
      expect(customNames).toContain("patch");
      expect(customNames).toContain("multi_patch");
      expect(customNames).toContain("fs_search");
      expect(customNames).toContain("find_files");
      expect(customNames).toContain("instrmcp");
      expect(customNames).toContain("safety_check");
      expect(customNames).toContain("memory_search");
      expect(customNames).toContain("submit_result");
    });

    it("does NOT have: edit, delegate, memory_save, measurement_plan", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.analyst, makeDeps(adapter));
      const allNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      const forbidden = ["edit", "delegate", "memory_save", "measurement_plan"];
      for (const f of forbidden) {
        expect(allNames).not.toContain(f);
      }
    });

    it("instrmcp is read-only", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.analyst, makeDeps(adapter));
      const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;
      expect(instrmcp.description).toContain("READ-ONLY");
    });
  });

  // ── Planner ──

  describe("Planner role tools", () => {
    it("base tools: only 'read'", async () => {
      const toolSet = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps());
      const baseNames = Object.keys(toolSet.baseToolsOverride);
      expect(baseNames).toEqual(["read"]);
    });

    it("custom tools include: instrmcp (read-only), safety_check, memory_search, submit_result", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps(adapter));
      const customNames = toolSet.customTools.map((t) => t.name);
      expect(customNames).toContain("instrmcp");
      expect(customNames).toContain("safety_check");
      expect(customNames).toContain("memory_search");
      expect(customNames).toContain("submit_result");
      // Planner instrmcp is read-only
      const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp");
      expect(instrmcp!.description).toContain("READ-ONLY");
    });

    it("does NOT have: bash, write, edit, delegate, memory_save, measurement_plan", async () => {
      const adapter = createMockAdapter([]);
      const toolSet = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps(adapter));
      const allNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      const forbidden = ["bash", "write", "edit", "delegate", "memory_save", "measurement_plan"];
      for (const f of forbidden) {
        expect(allNames).not.toContain(f);
      }
    });
  });

  // ── Cross-role invariants ──

  describe("Cross-role invariants", () => {
    it("no role has delegate tool (prevents recursion)", async () => {
      const adapter = createMockAdapter([]);
      for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
        const toolSet = await createSubagentTools(DEFAULT_ROLES[role], makeDeps(adapter));
        const allNames = [
          ...Object.keys(toolSet.baseToolsOverride),
          ...toolSet.customTools.map((t) => t.name),
        ];
        expect(allNames).not.toContain("delegate");
      }
    });

    it("all roles have submit_result", async () => {
      for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
        const toolSet = await createSubagentTools(DEFAULT_ROLES[role], makeDeps());
        const customNames = toolSet.customTools.map((t) => t.name);
        expect(customNames).toContain("submit_result");
      }
    });

    it("all roles have memory_search but NOT memory_save", async () => {
      for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
        const toolSet = await createSubagentTools(DEFAULT_ROLES[role], makeDeps());
        const customNames = toolSet.customTools.map((t) => t.name);
        expect(customNames).toContain("memory_search");
        expect(customNames).not.toContain("memory_save");
      }
    });

    it("no role has check_background", async () => {
      const parentOnly = ["check_background"];
      for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
        const toolSet = await createSubagentTools(DEFAULT_ROLES[role], makeDeps());
        const allNames = [
          ...Object.keys(toolSet.baseToolsOverride),
          ...toolSet.customTools.map((t) => t.name),
        ];
        for (const f of parentOnly) {
          expect(allNames).not.toContain(f);
        }
      }
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Part 3: Behavior Boundary Tests
// ═══════════════════════════════════════════════════════════════════════

describe("Part 3: Behavior Boundaries", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-e2e-boundary-"));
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

  it("planner cannot execute bash (no bash tool in tool set)", async () => {
    const toolSet = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps());
    const baseNames = Object.keys(toolSet.baseToolsOverride);
    const customNames = toolSet.customTools.map((t) => t.name);
    const allNames = [...baseNames, ...customNames];

    // Planner has no bash tool — the Pi-Agent SDK would reject any bash tool call
    expect(allNames).not.toContain("bash");
    // Verify planner only has read as base tool
    expect(baseNames).toEqual(["read"]);
  });

  it("scout instrmcp blocks param_hide (read-only enforcement)", async () => {
    const adapter = createMockAdapter([
      { name: "qcodes_instrument_info", annotations: { readOnlyHint: true } },
    ]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc-1",
      { param_hide: "MockDAC.*.smc" },
      undefined,
      undefined,
      undefined as any,
    );

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
    expect(data.message).toContain("param_hide");
    expect(data.message).toContain("blocked");
  });

  it("scout instrmcp blocks param_show (read-only enforcement)", async () => {
    const adapter = createMockAdapter([]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc-1",
      { param_show: "MockDAC.*.voltage" },
      undefined,
      undefined,
      undefined as any,
    );

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
  });

  it("scout instrmcp blocks call on non-read-only tool", async () => {
    const adapter = createMockAdapter([
      { name: "qcodes_set_parameter", annotations: { destructiveHint: true } },
    ]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc-1",
      { tool: "qcodes_set_parameter", args: { name: "dac_ch1", value: 0.5 } },
      undefined,
      undefined,
      undefined as any,
    );

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
    expect(data.tool).toBe("qcodes_set_parameter");
    expect(data.message).toContain("not read-only");
  });

  it("scout instrmcp blocks call on tool with no annotations (deny-by-default)", async () => {
    const adapter = createMockAdapter([
      { name: "unknown_tool" }, // No annotations
    ]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc-1",
      { tool: "unknown_tool", args: {} },
      undefined,
      undefined,
      undefined as any,
    );

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
    expect(data.tool).toBe("unknown_tool");
  });

  it("scout instrmcp allows call on read-only tool", async () => {
    const adapter = createMockAdapter(
      [{ name: "qcodes_instrument_info", annotations: { readOnlyHint: true } }],
      { content: [{ type: "text", text: JSON.stringify({ instruments: ["dac1", "lockin1"] }) }] },
    );
    const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc-1",
      { tool: "qcodes_instrument_info", args: { name: "*" } },
      undefined,
      undefined,
      undefined as any,
    );

    const data = parseResult(result);
    expect(data.error).toBeUndefined();
    expect(data.instruments).toEqual(["dac1", "lockin1"]);
  });

  it("scout instrmcp allows status, search, describe (non-call operations)", async () => {
    const adapter = createMockAdapter([
      { name: "qcodes_instrument_info", annotations: { readOnlyHint: true } },
    ]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.scout, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    // Status
    const statusResult = await instrmcp.execute("tc-1", { status: true }, undefined, undefined, undefined as any);
    expect(parseResult(statusResult).connected).toBe(true);

    // Search
    const searchResult = await instrmcp.execute("tc-2", { search: "instrument" }, undefined, undefined, undefined as any);
    expect(parseResult(searchResult).results).toBeDefined();

    // Describe
    const descResult = await instrmcp.execute("tc-3", { describe: "qcodes_instrument_info" }, undefined, undefined, undefined as any);
    expect(parseResult(descResult).name).toBe("qcodes_instrument_info");
  });

  it("planner has shared-readonly instrmcp (mcpAccess: shared-readonly)", async () => {
    const adapter = createMockAdapter([]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.planner, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp");
    expect(instrmcp).toBeDefined();
    expect(instrmcp!.description).toContain("READ-ONLY");
    expect(toolSet.ownAdapter).toBeNull();
  });

  it("analyst instrmcp is also read-only (blocks non-read-only calls)", async () => {
    const adapter = createMockAdapter([
      { name: "measureit_sweep1d" }, // No readOnlyHint
    ]);
    const toolSet = await createSubagentTools(DEFAULT_ROLES.analyst, makeDeps(adapter));
    const instrmcp = toolSet.customTools.find((t) => t.name === "instrmcp")!;

    const result = await instrmcp.execute(
      "tc-1",
      { tool: "measureit_sweep1d", args: {} },
      undefined,
      undefined,
      undefined as any,
    );

    const data = parseResult(result);
    expect(data.error).toBe("read_only_access");
  });

  it("no subagent can recurse (delegate tool not available)", async () => {
    const adapter = createMockAdapter([]);
    for (const role of ["scout", "worker", "analyst", "planner"] as SubagentRole[]) {
      const toolSet = await createSubagentTools(DEFAULT_ROLES[role], makeDeps(adapter));
      const allNames = [
        ...Object.keys(toolSet.baseToolsOverride),
        ...toolSet.customTools.map((t) => t.name),
      ];
      expect(allNames).not.toContain("delegate");
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Part 4: Full Pipeline Test
// ═══════════════════════════════════════════════════════════════════════

describe("Part 4: Full Pipeline (delegate → SubagentRunner → submit_result → parent)", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrompt.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (memoryManager) memoryManager.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("delegate tool creates runner, runs subagent, and returns structured result", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    // Mock prompt: simulate subagent calling submit_result
    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-mock", {
          status: "completed",
          findings: ["Found 3 instruments: dac1, dac2, lockin1"],
          warnings: ["dac1.ch01 near safety limit"],
          data_paths: [],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const roles = createMockRoles("scout");
    const delegateTool = createDelegateTool(new DelegateOrchestrator(runner), roles);

    expect(delegateTool.name).toBe("delegate");
    expect(delegateTool.description).toContain("subagent");

    const result = await delegateTool.execute(
      "tc-delegate-1",
      { tasks: [{ role: "scout", task: "List all instruments" }] },
    );

    const data = parseResult(result);
    expect(data[0].role).toBe("scout");
    expect(data[0].status).toBe("completed");
    expect(data[0].findings).toEqual(["Found 3 instruments: dac1, dac2, lockin1"]);
    expect(data[0].warnings).toEqual(["dac1.ch01 near safety limit"]);
    expect(data[0].usage).toBeDefined();
    expect(data[0].transcript).toBeDefined();
  });

  it("delegate tool returns error result when runner fails", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    mockPrompt.mockRejectedValue(new Error("MCP connection refused"));

    const runner = new SubagentRunner(setup.deps);
    const roles = createMockRoles("worker");
    const delegateTool = createDelegateTool(new DelegateOrchestrator(runner), roles);

    const result = await delegateTool.execute(
      "tc-delegate-2",
      { tasks: [{ role: "worker", task: "Run sweep on dac1" }] },
    );

    const data = parseResult(result);
    expect(data[0].role).toBe("worker");
    expect(data[0].status).toBe("error");
    expect(data[0].error).toBe("MCP connection refused");
  });

  it("delegate tool passes context from parent to subagent", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    let capturedMessage = "";
    mockPrompt.mockImplementation(async (msg: string) => {
      capturedMessage = msg;
      // Call submit_result
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-mock", {
          status: "completed",
          findings: ["Confirmed pinch-off"],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const roles = createMockRoles("scout");
    const delegateTool = createDelegateTool(new DelegateOrchestrator(runner), roles);

    await delegateTool.execute(
      "tc-delegate-3",
      {
        tasks: [{
          role: "scout",
          task: "Verify pinch-off",
          context: "Parent measured pinch-off at -1.2V on QPC1",
        }],
      },
    );

    expect(capturedMessage).toContain("Verify pinch-off");
    expect(capturedMessage).toContain("Parent measured pinch-off at -1.2V on QPC1");
    expect(capturedMessage).toContain("Context from Parent");
  });

  it("FIX VERIFIED: delegate tool succeeds with custom-anthropic provider after model resolution fix", async () => {
    /**
     * Full pipeline test with the real user config: custom-anthropic provider.
     * Previously failed because SubagentRunner resolved model to null.
     * Now uses resolveModelFromConfig() for proper fallback.
     */
    const setup = createRunnerDepsWithCustomProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    // Mock prompt to call submit_result successfully
    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-mock", {
          status: "completed",
          findings: ["Found instruments"],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const roles = createMockRoles("scout");
    const delegateTool = createDelegateTool(new DelegateOrchestrator(runner), roles);

    const result = await delegateTool.execute(
      "tc-delegate-4",
      { tasks: [{ role: "scout", task: "List all instruments" }] },
    );

    const data = parseResult(result);

    // After the fix, this should be a successful completion
    expect(data[0].status).toBe("completed");
    expect(data[0].findings).toEqual(["Found instruments"]);

    // Verify the model was resolved correctly via initialState
    const agentArgs = (Agent as any).mock.calls[0][0];
    expect(agentArgs.initialState.model).toBeDefined();
    expect(agentArgs.initialState.model).not.toBeNull();
    expect(agentArgs.initialState.model.id).toBe("claude-sonnet-4-5");
  });

  it("delegate returns partial when submit_result not called", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    // Prompt runs but doesn't call submit_result
    mockPrompt.mockResolvedValue(undefined);

    const runner = new SubagentRunner(setup.deps);
    const roles = createMockRoles("analyst");
    const delegateTool = createDelegateTool(new DelegateOrchestrator(runner), roles);

    const result = await delegateTool.execute(
      "tc-delegate-5",
      { tasks: [{ role: "analyst", task: "Analyze data" }] },
    );

    const data = parseResult(result);
    expect(data[0].role).toBe("analyst");
    expect(data[0].status).toBe("partial");
    expect(data[0].findings[0]).toContain("submit_result");
  });

  it("delegate catches runner exceptions and returns error JSON", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    // Make the runner throw a non-standard error
    mockPrompt.mockRejectedValue(new Error("Unexpected SDK error"));

    const runner = new SubagentRunner(setup.deps);
    const roles = createMockRoles("planner");
    const delegateTool = createDelegateTool(new DelegateOrchestrator(runner), roles);

    const result = await delegateTool.execute(
      "tc-delegate-6",
      { tasks: [{ role: "planner", task: "Design sweep protocol" }] },
    );

    // SubagentRunner catches the error internally and returns an error SubagentResult.
    // delegate tool's formatResult() turns it into structured JSON with error field.
    const data = parseResult(result);
    expect(data[0].role).toBe("planner");
    expect(data[0].status).toBe("error");
    expect(data[0].error).toContain("Unexpected SDK error");
  });

  it("transcript is saved for both successful and failed runs", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    // Success case
    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-mock", {
          status: "completed",
          findings: ["Success"],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "Test transcript" });
    expect(existsSync(result.transcriptPath)).toBe(true);

    const content = readFileSync(result.transcriptPath, "utf-8");
    expect(content).toContain("# Subagent Transcript: scout");
    expect(content).toContain("Test transcript");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Part 5: Prompt Builder E2E Tests
// ═══════════════════════════════════════════════════════════════════════

describe("Part 5: Prompt Builder — role-specific content and tool listing", () => {
  it("scout prompt includes only SOUL.md and INSTRUMENTS.md workspace files", () => {
    const prompt = buildSubagentPrompt(DEFAULT_ROLES.scout, WORKSPACE_DIR, "List instruments");
    expect(prompt).toContain("<!-- SOUL.md -->");
    expect(prompt).toContain("<!-- INSTRUMENTS.md -->");
    // Should NOT include files not in scout's workspaceFiles
    expect(prompt).not.toContain("<!-- SAFETY.md -->");
    expect(prompt).not.toContain("<!-- WORKFLOW.md -->");
    expect(prompt).not.toContain("<!-- TOOLS.md -->");
  });

  it("worker prompt includes SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md", () => {
    const prompt = buildSubagentPrompt(DEFAULT_ROLES.worker, WORKSPACE_DIR, "Run sweep");
    expect(prompt).toContain("<!-- SOUL.md -->");
    expect(prompt).toContain("<!-- SAFETY.md -->");
    expect(prompt).toContain("<!-- INSTRUMENTS.md -->");
    expect(prompt).toContain("<!-- WORKFLOW.md -->");
    expect(prompt).toContain("<!-- TOOLS.md -->");
  });

  it("analyst prompt includes SOUL.md and TOOLS.md only", () => {
    const prompt = buildSubagentPrompt(DEFAULT_ROLES.analyst, WORKSPACE_DIR, "Analyze data");
    expect(prompt).toContain("<!-- SOUL.md -->");
    expect(prompt).toContain("<!-- TOOLS.md -->");
    expect(prompt).not.toContain("<!-- SAFETY.md -->");
    expect(prompt).not.toContain("<!-- INSTRUMENTS.md -->");
    expect(prompt).not.toContain("<!-- WORKFLOW.md -->");
  });

  it("planner prompt includes all 5 workspace files", () => {
    const prompt = buildSubagentPrompt(DEFAULT_ROLES.planner, WORKSPACE_DIR, "Plan task");
    expect(prompt).toContain("<!-- SOUL.md -->");
    expect(prompt).toContain("<!-- SAFETY.md -->");
    expect(prompt).toContain("<!-- INSTRUMENTS.md -->");
    expect(prompt).toContain("<!-- WORKFLOW.md -->");
    expect(prompt).toContain("<!-- TOOLS.md -->");
  });

  it("tool listing matches actual role tools for each role", () => {
    for (const [roleName, config] of Object.entries(DEFAULT_ROLES)) {
      const prompt = buildSubagentPrompt(config, WORKSPACE_DIR, "test");
      const allToolNames = [...config.baseTools, ...config.customTools];
      for (const tool of allToolNames) {
        expect(prompt).toContain(tool);
      }
    }
  });

  it("all role prompts include submit_result instructions", () => {
    for (const [roleName, config] of Object.entries(DEFAULT_ROLES)) {
      const prompt = buildSubagentPrompt(config, WORKSPACE_DIR, "test");
      expect(prompt).toContain("submit_result");
      expect(prompt).toContain("findings");
      expect(prompt).toContain("warnings");
      expect(prompt).toContain("data_paths");
    }
  });

  it("budget notice reflects role-specific limits", () => {
    // Scout default: 200,000 tokens, 100 turns
    const scoutPrompt = buildSubagentPrompt(DEFAULT_ROLES.scout, WORKSPACE_DIR, "test");
    expect(scoutPrompt).toContain("200,000");
    expect(scoutPrompt).toContain("100 turns");

    // Custom role with different limits
    const customRole: RoleConfig = {
      ...DEFAULT_ROLES.scout,
      maxTokens: 50_000,
      maxTurns: 25,
    };
    const customPrompt = buildSubagentPrompt(customRole, WORKSPACE_DIR, "test");
    expect(customPrompt).toContain("50,000");
    expect(customPrompt).toContain("25 turns");
  });

  it("buildTaskMessage includes task, context, and submit_result instructions", () => {
    const msg = buildTaskMessage("Run 1D sweep on dac1.ch01", "Pinch-off at -1.2V");
    expect(msg).toContain("## Task");
    expect(msg).toContain("Run 1D sweep on dac1.ch01");
    expect(msg).toContain("## Context from Parent");
    expect(msg).toContain("Pinch-off at -1.2V");
    expect(msg).toContain("submit_result");
    expect(msg).toContain("partial");
  });

  it("buildTaskMessage omits context section when context is undefined", () => {
    const msg = buildTaskMessage("Simple task");
    expect(msg).toContain("## Task");
    expect(msg).toContain("Simple task");
    expect(msg).not.toContain("Context from Parent");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Part 6: Tool Scoping — baseToolsOverride keys match roleConfig.baseTools
// ═══════════════════════════════════════════════════════════════════════

describe("Part 6: Tool Scoping — baseTools exactly match roleConfig", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-e2e-scoping-"));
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

  it("for each role, baseToolsOverride keys === roleConfig.baseTools (no more, no less)", async () => {
    const adapter = createMockAdapter([]);
    for (const [roleName, config] of Object.entries(DEFAULT_ROLES)) {
      const toolSet = await createSubagentTools(config, makeDeps(adapter));
      const baseKeys = Object.keys(toolSet.baseToolsOverride).sort();
      const expected = [...config.baseTools].sort();
      expect(baseKeys).toEqual(expected);
    }
  });

  it("for each role, customTools names match roleConfig.customTools (with adapter)", async () => {
    const adapter = createMockAdapter([]);
    for (const role of ["scout", "analyst", "planner"] as SubagentRole[]) {
      const config = DEFAULT_ROLES[role];
      const toolSet = await createSubagentTools(config, makeDeps(adapter));
      const customNames = toolSet.customTools.map((t) => t.name).sort();
      const expected = [...config.customTools].sort();
      expect(customNames).toEqual(expected);
    }
  });

  it("worker customTools match roleConfig.customTools (with no mcpConfig)", async () => {
    // Worker with no mcpConfig still gets instrmcp proxy (null adapter)
    const config = DEFAULT_ROLES.worker;
    const toolSet = await createSubagentTools(config, makeDeps());
    const customNames = toolSet.customTools.map((t) => t.name).sort();
    const expected = [...config.customTools].sort();
    expect(customNames).toEqual(expected);
  });

  it("custom role override changes tools correctly", async () => {
    // Override scout to remove memory_search and add safety_check
    const loadedMap = new Map(Object.entries(KNOWN_DEFAULT_ROLES));
    const customScout = resolveRoleConfig("scout", loadedMap, {
      scout: {
        customTools: ["instrmcp", "safety_check", "submit_result"],
      },
    });
    if (!customScout) throw new Error("scout role not found");
    const adapter = createMockAdapter([]);
    const toolSet = await createSubagentTools(customScout, makeDeps(adapter));
    const customNames = toolSet.customTools.map((t) => t.name).sort();
    expect(customNames).toContain("instrmcp");
    expect(customNames).toContain("safety_check");
    expect(customNames).toContain("submit_result");
    expect(customNames).not.toContain("memory_search");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Part 7: Result Capture Chain Tests
// ═══════════════════════════════════════════════════════════════════════

describe("Part 7: Result Capture Chain", () => {
  let tmpDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrompt.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (memoryManager) memoryManager.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("submit_result callback fires with correct structured payload", async () => {
    const callback = vi.fn();
    const tool = createSubmitResultTool(callback);

    await tool.execute("tc-1", {
      status: "completed",
      findings: ["Found dac1", "Found lockin1"],
      warnings: ["dac1 at limit"],
      data_paths: ["/tmp/data.db"],
      error_message: undefined,
    }, undefined, undefined, undefined as any);

    expect(callback).toHaveBeenCalledOnce();
    const payload: SubmitResultPayload = callback.mock.calls[0][0];
    expect(payload.status).toBe("completed");
    expect(payload.findings).toEqual(["Found dac1", "Found lockin1"]);
    expect(payload.warnings).toEqual(["dac1 at limit"]);
    expect(payload.dataPaths).toEqual(["/tmp/data.db"]);
    expect(payload.errorMessage).toBeUndefined();
  });

  it("first submit_result call wins (double-submit guard in runner)", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        // First call — should be captured
        await submitResult.execute("tc-1", {
          status: "completed",
          findings: ["First result"],
        }, undefined, undefined, undefined);
        // Second call — should be ignored
        await submitResult.execute("tc-2", {
          status: "error",
          findings: ["Second result"],
          error_message: "Should be ignored",
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "Double submit test" });

    expect(result.status).toBe("completed");
    expect(result.findings).toEqual(["First result"]);
    expect(result.errorMessage).toBeUndefined();
  });

  it("fallback result when submit_result never called", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    mockPrompt.mockResolvedValue(undefined);

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "analyst", task: "Forgot to submit" });

    expect(result.status).toBe("partial");
    expect(result.findings[0]).toContain("submit_result");
    expect(result.findings[0]).toContain("transcript");
    expect(result.warnings).toContain("submit_result tool was not called — result may be incomplete");
    expect(result.transcriptPath).toMatch(/-analyst\.md$/);
  });

  it("error result when session.prompt() throws (non-budget)", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    mockPrompt.mockRejectedValue(new Error("Connection refused"));

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "worker", task: "Fail test" });

    expect(result.status).toBe("error");
    expect(result.errorMessage).toBe("Connection refused");
    expect(result.findings).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.transcriptPath).toMatch(/-worker\.md$/);
    expect(existsSync(result.transcriptPath)).toBe(true);
  });

  it("budget exceeded returns partial result with budget message", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    // Override maxTurns to 1
    setup.deps.subagentConfig.roles = {
      scout: { maxTurns: 1, maxTokens: 999999 },
    };

    mockPrompt.mockImplementation(async () => {
      const subscribeCb = mockSubscribe.mock.calls[0]?.[0];
      if (subscribeCb) {
        subscribeCb({ type: "turn_start" });
      }
      throw new Error("aborted");
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "Budget test" });

    expect(result.status).toBe("partial");
    expect(result.findings[0]).toContain("budget exceeded");
    expect(result.warnings[0]).toContain("Budget limit reached");
  });

  it("submit_result payload maps correctly through SubagentResult", async () => {
    const setup = createRunnerDepsWithStandardProvider();
    tmpDir = setup.tmpDir;
    memoryManager = setup.memoryManager;

    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-1", {
          status: "partial",
          findings: ["Found some but not all"],
          warnings: ["Budget running low", "Unusual reading"],
          data_paths: ["/tmp/plot.png", "/tmp/data.csv"],
          error_message: "Ran out of time",
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "analyst", task: "Partial analysis" });

    // Verify all fields map through correctly
    expect(result.role).toBe("analyst");
    expect(result.task).toBe("Partial analysis");
    expect(result.status).toBe("partial");
    expect(result.findings).toEqual(["Found some but not all"]);
    expect(result.warnings).toEqual(["Budget running low", "Unusual reading"]);
    expect(result.dataPaths).toEqual(["/tmp/plot.png", "/tmp/data.csv"]);
    expect(result.errorMessage).toBe("Ran out of time");
    expect(result.tokenUsage).toBeDefined();
    expect(result.tokenUsage.turns).toBeGreaterThanOrEqual(0);
    expect(result.transcriptPath).toBeDefined();
  });
});
