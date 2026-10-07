/**
 * SubagentRunner lifecycle tests.
 * Uses vi.mock to replace Pi-Agent SDK classes with controllable mocks.
 * Separated from test-subagent.ts to avoid mock contamination.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, cpSync, existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORKSPACE_DIR = resolve(__dirname, "..", "workspace");

// ── SDK Mocks ──────────────────────────────────────────────────────────
// Mock only the session/agent constructors. Tool factories use real imports
// via vi.importActual so createSubagentTools still works.

const mockPrompt = vi.fn<any>().mockResolvedValue(undefined);
const mockSubscribe = vi.fn();
const mockGetContextUsage = vi.fn(() => ({ tokens: 5000, contextWindow: 200000, percent: 3 }));
const mockSessionDispose = vi.fn();
const mockAbort = vi.fn<any>().mockResolvedValue(undefined);
const mockSetAutoCompaction = vi.fn();
const mockReload = vi.fn().mockResolvedValue(undefined);

vi.mock("@earendil-works/pi-agent-core", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-agent-core")>("@earendil-works/pi-agent-core");
  return {
    ...actual,
    Agent: vi.fn().mockImplementation(function MockAgent() {
      return {};
    }),
  };
});

vi.mock("@earendil-works/pi-coding-agent", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>("@earendil-works/pi-coding-agent");
  return {
    ...actual,
    AgentSession: vi.fn().mockImplementation(function MockAgentSession(_opts: any) {
      return {
        setAutoCompactionEnabled: mockSetAutoCompaction,
        subscribe: mockSubscribe,
        prompt: mockPrompt,
        abort: mockAbort,
        getContextUsage: mockGetContextUsage,
        dispose: mockSessionDispose,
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
import { MemoryManager } from "../src/memory/index.js";
import type { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import type { ToolAnnotations } from "../src/mcp/types.js";
import type { QdevBotConfig } from "../src/config.js";
import { AgentSession } from "@earendil-works/pi-coding-agent";

// ── Helpers ─────────────────────────────────────────────────────────────

function createMockAdapter(
  tools: Array<{ name: string; annotations?: ToolAnnotations }> = [],
): InstrMCPAdapter {
  const annotationsMap = new Map<string, ToolAnnotations>();
  for (const t of tools) {
    if (t.annotations) annotationsMap.set(t.name, t.annotations);
  }
  return {
    getAnnotations: () => annotationsMap,
    call: async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }),
    status: () => ({ connected: true, serverUrl: "mock://", toolCount: tools.length, categories: {}, cacheAvailable: false }),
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

function createRunnerDeps(overrides: Partial<SubagentRunnerDeps> = {}): {
  deps: SubagentRunnerDeps;
  tmpDir: string;
  logDir: string;
  memoryManager: MemoryManager;
} {
  const tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-runner-test-"));
  const logDir = join(tmpDir, "subagent-logs");
  const memoryDir = join(tmpDir, "memory");
  const memoryManager = new MemoryManager(memoryDir);

  const config: QdevBotConfig = {
    models: { providers: {} },
    agent: { defaultModel: "anthropic/claude-sonnet-4-5", workspace: tmpDir, thinkingLevel: "high" },
    mcp: {},
  };

  const mockModelRegistry = {
    find: vi.fn().mockReturnValue({ id: "claude-sonnet-4-5", name: "Mock Model" }),
    list: vi.fn().mockReturnValue([]),
  };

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
    getApiKey: async () => "mock-api-key",
    ...overrides,
  };

  return { deps, tmpDir, logDir, memoryManager };
}

// ═══════════════════════════════════════════════════════════════════════
// SubagentRunner Lifecycle
// ═══════════════════════════════════════════════════════════════════════

describe("SubagentRunner lifecycle", () => {
  let tmpDir: string;
  let logDir: string;
  let memoryManager: MemoryManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrompt.mockResolvedValue(undefined);
    mockAbort.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (memoryManager) memoryManager.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates session and runs to completion with partial fallback", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "List instruments" });

    // Session was created and prompt was called
    expect(AgentSession).toHaveBeenCalledOnce();
    expect(mockPrompt).toHaveBeenCalledOnce();
    expect(mockSetAutoCompaction).toHaveBeenCalledWith(false);
    expect(mockSessionDispose).toHaveBeenCalledOnce();

    // Since mock prompt doesn't call submit_result, we get fallback
    expect(result.role).toBe("scout");
    expect(result.task).toBe("List instruments");
    expect(result.status).toBe("partial");
    expect(result.findings[0]).toContain("submit_result");
    expect(result.warnings[0]).toContain("submit_result");
    expect(result.transcriptPath).toContain("scout.md");
  });

  it("builds delegated file tools in the effective session folder", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;
    const recordedFolder = join(tmpDir, "recorded-session-folder");
    mkdirSync(recordedFolder, { recursive: true });
    setup.deps.cwd = recordedFolder;

    const runner = new SubagentRunner(setup.deps);
    await runner.run({ role: "worker", task: "write one delegated file" });
    const sessionOptions = vi.mocked(AgentSession).mock.calls.at(-1)?.[0] as any;
    const writeTool = sessionOptions.baseToolsOverride.write;
    expect(writeTool).toBeDefined();
    await writeTool.execute("delegated-write", { path: "delegated.txt", content: "recorded cwd" });
    expect(readFileSync(join(recordedFolder, "delegated.txt"), "utf8")).toBe("recorded cwd");
    expect(existsSync(join(process.cwd(), "delegated.txt"))).toBe(false);
  });

  it("publishes active-run state for Desktop supervision", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;
    let release!: () => void;
    mockPrompt.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const runner = new SubagentRunner(setup.deps);
    const snapshots: number[] = [];
    const unsubscribe = runner.subscribeActivity(() => snapshots.push(runner.getActiveRuns().length));

    const running = runner.run({ role: "scout", task: "Inspect Station" });
    await vi.waitFor(() => {
      expect(mockPrompt).toHaveBeenCalledOnce();
      expect(runner.getActiveRuns()).toMatchObject([
        { role: "scout", task: "Inspect Station", status: "running" },
      ]);
    });
    release();
    await running;
    unsubscribe();

    expect(runner.getActiveRuns()).toEqual([]);
    expect(snapshots).toEqual([1, 0]);
  });

  it("aborts every live subagent execution and waits for authoritative reconciliation", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;
    let release!: () => void;
    mockPrompt.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    mockAbort.mockImplementationOnce(async () => { release(); });
    const runner = new SubagentRunner(setup.deps);

    const running = runner.run({ role: "scout", task: "Inspect Station" });
    await vi.waitFor(() => {
      expect(mockPrompt).toHaveBeenCalledOnce();
      expect(runner.getActiveRuns()).toHaveLength(1);
    });
    const activeId = runner.getActiveRuns()[0]!.id;

    await expect(runner.abortAll(1_000)).resolves.toEqual({ requestedIds: [activeId], remainingIds: [] });
    expect(mockAbort).toHaveBeenCalledOnce();
    await running;
    expect(runner.getActiveRuns()).toEqual([]);
  });

  it("captures submit_result when subagent calls it", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    // Mock prompt: find and call the submit_result tool from customTools
    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-mock", {
          status: "completed",
          findings: ["Found dac1 (MockDAC)", "Found lockin1 (SR830)"],
          warnings: ["dac1.ch01 at unusual voltage"],
          data_paths: ["/tmp/data.csv"],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "List instruments" });

    expect(result.status).toBe("completed");
    expect(result.findings).toEqual(["Found dac1 (MockDAC)", "Found lockin1 (SR830)"]);
    expect(result.warnings).toEqual(["dac1.ch01 at unusual voltage"]);
    expect(result.dataPaths).toEqual(["/tmp/data.csv"]);
    expect(result.role).toBe("scout");
    expect(result.task).toBe("List instruments");
  });

  it("uses transcript fallback when submit_result not called", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    // Prompt resolves without calling submit_result
    mockPrompt.mockResolvedValue(undefined);

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "analyst", task: "Analyze pinch-off data" });

    expect(result.status).toBe("partial");
    expect(result.findings[0]).toContain("transcript");
    expect(result.findings[0]).toContain(result.transcriptPath);
    expect(result.warnings).toContain("submit_result tool was not called — result may be incomplete");
  });

  it("writes transcript file to log directory", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "List instruments" });

    // Transcript file exists
    expect(existsSync(result.transcriptPath)).toBe(true);
    const content = readFileSync(result.transcriptPath, "utf-8");
    expect(content).toContain("# Subagent Transcript: scout");
    expect(content).toContain("**Task:** List instruments");
    // Should contain the task message (logged via logUser)
    expect(content).toContain("List instruments");

    // File is in the logDir
    expect(result.transcriptPath.startsWith(logDir)).toBe(true);
    expect(result.transcriptPath).toMatch(/-scout\.md$/);
  });

  it("handles errors and returns error status", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    // Mock prompt throws
    mockPrompt.mockRejectedValue(new Error("API connection failed"));

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "worker", task: "Run sweep" });

    expect(result.status).toBe("error");
    expect(result.errorMessage).toBe("API connection failed");
    expect(result.role).toBe("worker");
    expect(result.task).toBe("Run sweep");
    // Transcript should still be saved
    expect(existsSync(result.transcriptPath)).toBe(true);
  });

  it("passes context string to subagent task message", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    let capturedMessage = "";
    mockPrompt.mockImplementation(async (msg: string) => {
      capturedMessage = msg;
    });

    const runner = new SubagentRunner(setup.deps);
    await runner.run({
      role: "scout",
      task: "Find instruments",
      context: "Parent measured pinch-off at -1.2V on QPC1",
    });

    expect(capturedMessage).toContain("Find instruments");
    expect(capturedMessage).toContain("Parent measured pinch-off at -1.2V on QPC1");
    expect(capturedMessage).toContain("Context from Parent");
  });

  it("records token usage from context usage", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    mockGetContextUsage.mockReturnValue({ tokens: 12500, contextWindow: 200000, percent: 6 });

    // Have submit_result called so we get a completed result
    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        await submitResult.execute("tc-mock", {
          status: "completed",
          findings: ["Done"],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "Quick check" });

    expect(result.tokenUsage.inputTokens).toBe(12500);
    expect(result.tokenUsage.totalTokens).toBe(12500);
  });

  it("captures only the first submit_result call (double-submission guard)", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    // Mock prompt: call submit_result twice with different data
    mockPrompt.mockImplementation(async () => {
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      const submitResult = sessionArgs.customTools.find((t: any) => t.name === "submit_result");
      if (submitResult) {
        // First call
        await submitResult.execute("tc-1", {
          status: "completed",
          findings: ["First result — should be kept"],
          warnings: ["First warning"],
        }, undefined, undefined, undefined);
        // Second call — should be ignored by first-wins guard
        await submitResult.execute("tc-2", {
          status: "error",
          findings: ["Second result — should be ignored"],
          warnings: ["Second warning"],
        }, undefined, undefined, undefined);
      }
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "Double submit test" });

    // First result wins
    expect(result.status).toBe("completed");
    expect(result.findings).toEqual(["First result — should be kept"]);
    expect(result.warnings).toEqual(["First warning"]);
    // Second result is ignored
    expect(result.findings).not.toContain("Second result — should be ignored");
  });

  it("returns partial result when turn budget is exceeded", async () => {
    const setup = createRunnerDeps();
    tmpDir = setup.tmpDir;
    logDir = setup.logDir;
    memoryManager = setup.memoryManager;

    // Override maxTurns to a low value
    setup.deps.subagentConfig.roles = {
      scout: { maxTurns: 1, maxTokens: 999999 },
    };

    // Mock: prompt triggers subscriber with turn_start events then throws (abort)
    mockPrompt.mockImplementation(async () => {
      // Simulate the subscription handler getting called
      const sessionArgs = (AgentSession as any).mock.calls[0][0];
      // The subscribe callback gets the turn_start event
      const subscribeCb = mockSubscribe.mock.calls[0]?.[0];
      if (subscribeCb) {
        // First turn
        subscribeCb({ type: "turn_start" });
        // This triggers abort because maxTurns=1
      }
      // Simulate the abort causing an error
      throw new Error("aborted");
    });

    const runner = new SubagentRunner(setup.deps);
    const result = await runner.run({ role: "scout", task: "Budget test" });

    expect(result.status).toBe("partial");
    expect(result.findings[0]).toContain("budget exceeded");
    expect(result.warnings[0]).toContain("Budget limit reached");
  });
});
