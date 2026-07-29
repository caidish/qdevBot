import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AgentSession } from "@mariozechner/pi-coding-agent";
import type { QdevBotSession } from "../../src/agent.js";

const paths = vi.hoisted(() => ({ workspace: "" }));
vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return { ...actual, getWorkspaceDir: () => paths.workspace };
});

import {
  DesktopHarnessCommandExecutor,
  type DesktopHarnessCommandCallbacks,
} from "../../src/desktop/harness-commands.js";
import { ContinuationDriver } from "../../src/loop/driver.js";
import { buildLoopShouldContinue } from "../../src/loop/controller.js";
import { GoalController } from "../../src/goal/controller.js";
import { DEFAULT_HOOKS } from "../../src/hooks/index.js";
import { buildQdevBotSystemPrompt, PromptMode } from "../../src/prompts/index.js";
import { resolveCompactionConfig, resolveToolsConfig } from "../../src/config.js";
import { buildCompactInstructions } from "../../src/compaction/index.js";
import { BackgroundTaskManager } from "../../src/background/manager.js";
import { parseGoalCommand, parseLoopCommand } from "../../src/tui/mode-commands.js";

interface FixtureOptions {
  adapter?: Record<string, unknown> | null;
  indexer?: Record<string, unknown> | null;
  model?: Record<string, unknown> | null;
}

function fixture(options: FixtureOptions = {}) {
  const prompt = vi.fn(async () => {});
  const steer = vi.fn();
  const abort = vi.fn(async () => {});
  const clearView = vi.fn();
  const requestExit = vi.fn();
  const requestSettings = vi.fn();
  const emitText = vi.fn();
  const emitState = vi.fn();
  const setLoopState = vi.fn();
  const compact = vi.fn(async () => {});
  const runLoop = vi.fn(async (input: { onIteration?: (value: { iteration: number }) => void }) => {
    input.onIteration?.({ iteration: 1 });
    return { stopReason: "model_stop", iterations: 1, usage: {}, lastText: "done" };
  });
  const defaultModel = {
    id: "model",
    name: "Model",
    provider: "provider",
    contextWindow: 100_000,
    reasoning: true,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  const goalView = { active: null, queue: [] };
  const goalController = {
    listQueue: vi.fn(() => goalView),
    peekActive: vi.fn(() => null),
    startGoal: vi.fn(),
    drive: vi.fn(async () => []),
    resumeAndRun: vi.fn(async () => ({ stopReason: "model_stop" })),
    pauseGoal: vi.fn(),
    cancelAndPromote: vi.fn(),
    skip: vi.fn(),
    enqueue: vi.fn(),
    removeFromQueue: vi.fn(),
    reorderQueue: vi.fn(),
    clearQueue: vi.fn(),
  };
  const bot = {
    session: {
      prompt,
      steer,
      abort,
      messages: [{ role: "user", content: "preserved context" }],
      model: options.model === undefined ? defaultModel : options.model,
      thinkingLevel: "high",
      setThinkingLevel: vi.fn(),
      setModel: vi.fn(async () => {}),
      modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
      getActiveToolNames: vi.fn(() => ["read", "instrmcp"]),
    },
    config: { agent: { defaultModel: "provider/model", thinkingLevel: "high" } },
    compact,
    getWorkspaceIndexer: vi.fn(() => options.indexer ?? null),
    getContextUsage: vi.fn(() => ({ tokens: 25_000, contextWindow: 100_000, percent: 25 })),
    instrMCPAdapter: options.adapter ?? null,
    loopController: { runLoop },
    goalController,
  } as unknown as QdevBotSession;
  const callbacks: DesktopHarnessCommandCallbacks = {
    emitText,
    emitState,
    clearView,
    requestExit,
    requestSettings,
    setLoopState,
  };
  return {
    executor: new DesktopHarnessCommandExecutor(bot, callbacks),
    bot,
    prompt,
    steer,
    abort,
    clearView,
    requestExit,
    requestSettings,
    emitText,
    emitState,
    setLoopState,
    compact,
    runLoop,
    goalController,
  };
}

function mcpAdapter(overrides: Record<string, unknown> = {}) {
  return {
    status: vi.fn(() => ({
      connected: true,
      serverUrl: "http://127.0.0.1:8123/mcp",
      toolCount: 2,
      categories: { qcodes: 1, notebook: 1 },
      cacheAvailable: true,
    })),
    search: vi.fn((query: string) => query === "no-match" ? [] : [
      { name: "qcodes_get", description: "Read voltage" },
      { name: "measureit_sweep1d", description: "Sweep voltage" },
    ]),
    describe: vi.fn(async (name: string) => name === "missing" ? null : ({
      name,
      description: "Read an instrument parameter",
      inputSchema: { type: "object", properties: { parameter: { type: "string" } } },
    })),
    getAnnotations: vi.fn(() => new Map([
      ["qcodes_get", { readOnlyHint: true }],
      ["measureit_sweep1d", { destructiveHint: true }],
    ])),
    listResources: vi.fn(async () => [
      { name: "station-example", uri: "instrmcp://examples/station", description: "Station YAML" },
    ]),
    disconnect: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    getToolNames: vi.fn(() => ["qcodes_get", "measureit_sweep1d"]),
    ...overrides,
  };
}

function indexer(results: Array<Record<string, unknown>> = []) {
  return {
    status: vi.fn(() => ({ filesIndexed: 3, sectionsIndexed: 7, lastReindexAt: 1_700_000_000_000 })),
    reindex: vi.fn(() => ({ filesIndexed: 3, sectionsIndexed: 7 })),
    search: vi.fn((_query: string, _limit: number) => results),
  };
}

class DriverSession {
  readonly sessionId = "cli-parity-session";
  messages: AgentMessage[] = [];
  promptCount = 0;
  private listeners = new Set<(event: unknown) => void>();
  constructor(private readonly onPrompt?: (session: DriverSession) => void | Promise<void>) {}
  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async prompt(): Promise<void> {
    this.promptCount += 1;
    await this.onPrompt?.(this);
  }
  async abort(): Promise<void> {}
  getLastAssistantText(): string { return "done"; }
  getContextUsage() { return { tokens: 0, contextWindow: 100_000, percent: 0 }; }
}

const asSession = (session: DriverSession): AgentSession => session as unknown as AgentSession;

function goalController(
  goalsDir: string,
  onPrompt?: (controller: GoalController, session: DriverSession) => void | Promise<void>,
): { controller: GoalController; session: DriverSession } {
  let controller!: GoalController;
  const session = new DriverSession(async () => onPrompt?.(controller, session));
  let nextId = 0;
  controller = new GoalController({
    goalConfig: { defaultBudget: {}, queue: { spawnCap: { maxEnqueuesPerRun: 5, maxQueueLength: 20 } } },
    loopConfig: { maxIterationsDefault: 10, hardCap: 20 },
    recapConfig: { enabled: false, maxChars: 1_500 },
    goalsDir,
    idGen: () => `goal-${++nextId}`,
  });
  controller.attachSession(asSession(session));
  return { controller, session };
}

let workspaceRoot = "";

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "qdevbot-cli-parity-"));
  paths.workspace = workspaceRoot;
  mkdirSync(join(workspaceRoot, "skills", "calibration"), { recursive: true });
  writeFileSync(join(workspaceRoot, "SOUL.md"), "# SOUL\nMeasure carefully.");
  writeFileSync(join(workspaceRoot, "WORKFLOW.md"), "# Workflow\nConfirm safety.");
  writeFileSync(join(workspaceRoot, "skills", "calibration", "SKILL.md"), "# Calibration skill\nUse reference standards.");
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("executable CLI/Desktop parity matrix", () => {
  it("[CLI-HELP-001] renders shared help and keybindings", async () => {
    const f = fixture();
    await f.executor.submit("/help");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/Available commands:[\s\S]*\/goal[\s\S]*Keybindings:[\s\S]*esc/));
  });

  it("[CLI-CLEAR-001] clears only the rendered view and preserves Agent context", async () => {
    const f = fixture();
    const messages = (f.bot.session as unknown as { messages: unknown[] }).messages;
    await f.executor.submit("/clear");
    expect(f.clearView).toHaveBeenCalledOnce();
    expect(messages).toEqual([{ role: "user", content: "preserved context" }]);
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-MEMORY-001] renders an existing workspace memory", async () => {
    writeFileSync(join(workspaceRoot, "MEMORY.md"), "# Memory\nGate calibration is 1.2 mV.");
    const f = fixture();
    await f.executor.submit("/memory");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("Gate calibration is 1.2 mV"));
    rmSync(join(workspaceRoot, "MEMORY.md"));
  });

  it("[CLI-MEMORY-002] reports absent and empty workspace memory without prompting the model", async () => {
    const f = fixture();
    await f.executor.submit("/memory");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("No memory file found"));
    writeFileSync(join(workspaceRoot, "MEMORY.md"), " \n");
    await f.executor.submit("/memory");
    expect(f.emitText).toHaveBeenLastCalledWith("Memory file is empty.");
    rmSync(join(workspaceRoot, "MEMORY.md"));
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-CONTEXT-001] renders model, usage, workspace, tools, MCP, skills, and memory sections", async () => {
    const f = fixture({ adapter: mcpAdapter() });
    await f.executor.submit("/context");
    const text = f.emitText.mock.calls[0][0] as string;
    expect(text).toMatch(/provider\/model/);
    expect(text).toMatch(/25\.0k \/ 100k tokens \(25%\)/);
    expect(text).toContain("SOUL.md");
    expect(text).toContain("skill:calibration");
    expect(text).toContain("qcodes_get");
    expect(text).toContain("read");
  });

  it("[CLI-COMPACT-001] invokes the physics-aware compactor with default instructions", async () => {
    const f = fixture();
    await f.executor.submit("/compact");
    expect(f.compact).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(f.emitText).toHaveBeenCalledWith("Compaction complete.");
    expect(f.emitState).toHaveBeenCalledOnce();
  });

  it("[CLI-COMPACT-002] forwards user retention instructions verbatim", async () => {
    const f = fixture();
    await f.executor.submit("/compact retain calibration");
    expect(f.compact).toHaveBeenCalledExactlyOnceWith("retain calibration");
  });

  it("[CLI-COMPACT-003] never publishes false completion or refreshed state when compaction fails", async () => {
    const f = fixture();
    f.compact.mockRejectedValueOnce(new Error("context service failed"));
    await expect(f.executor.submit("/compact")).rejects.toThrow("context service failed");
    expect(f.emitText).not.toHaveBeenCalledWith("Compaction complete.");
    expect(f.emitState).not.toHaveBeenCalled();
  });

  it("[CLI-MCP-001] renders default MCP status", async () => {
    const adapter = mcpAdapter();
    const f = fixture({ adapter });
    await f.executor.submit("/mcp");
    expect(adapter.status).toHaveBeenCalledOnce();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/Connected[\s\S]*127\.0\.0\.1:8123[\s\S]*qcodes/));
  });

  it("[CLI-MCP-002] renders explicit MCP status", async () => {
    const adapter = mcpAdapter();
    const f = fixture({ adapter });
    await f.executor.submit("/mcp status");
    expect(adapter.status).toHaveBeenCalledOnce();
    expect(f.emitState).toHaveBeenCalledOnce();
  });

  it("[CLI-MCP-003] lists tools with read-only and destructive annotations", async () => {
    const adapter = mcpAdapter();
    const f = fixture({ adapter });
    await f.executor.submit("/mcp tools");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/qcodes_get.*🔒[\s\S]*measureit_sweep1d.*⚠️/));
  });

  it("[CLI-MCP-004] searches MCP tools through the adapter", async () => {
    const adapter = mcpAdapter();
    const f = fixture({ adapter });
    await f.executor.submit("/mcp search voltage");
    expect(adapter.search).toHaveBeenCalledWith("voltage");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("measureit_sweep1d"));
  });

  it("[CLI-MCP-005] reports an empty MCP search", async () => {
    const f = fixture({ adapter: mcpAdapter() });
    await f.executor.submit("/mcp search no-match");
    expect(f.emitText).toHaveBeenCalledWith("No tools matching 'no-match'.");
  });

  it("[CLI-MCP-006] describes a real MCP tool schema", async () => {
    const f = fixture({ adapter: mcpAdapter() });
    await f.executor.submit("/mcp describe qcodes_get");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/## qcodes_get[\s\S]*Read an instrument parameter[\s\S]*"parameter"/));
  });

  it("[CLI-MCP-007] reports a missing MCP tool", async () => {
    const f = fixture({ adapter: mcpAdapter() });
    await f.executor.submit("/mcp describe missing");
    expect(f.emitText).toHaveBeenCalledWith("Tool 'missing' not found.");
  });

  it("[CLI-MCP-008] lists MCP resources and URIs", async () => {
    const adapter = mcpAdapter();
    const f = fixture({ adapter });
    await f.executor.submit("/mcp resources");
    expect(adapter.listResources).toHaveBeenCalledOnce();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/station-example[\s\S]*instrmcp:\/\/examples\/station/));
  });

  it("[CLI-MCP-009] reconnects MCP by disconnecting before connecting", async () => {
    const order: string[] = [];
    const adapter = mcpAdapter({
      disconnect: vi.fn(async () => { order.push("disconnect"); }),
      connect: vi.fn(async () => { order.push("connect"); }),
    });
    const f = fixture({ adapter });
    await f.executor.submit("/mcp reconnect");
    expect(order).toEqual(["disconnect", "connect"]);
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("Reconnected to instrMCP"));
  });

  it("[CLI-MCP-010] reports reconnect failure and does not claim success", async () => {
    const adapter = mcpAdapter({ connect: vi.fn(async () => { throw new Error("offline"); }) });
    const f = fixture({ adapter });
    await f.executor.submit("/mcp reconnect");
    expect(f.emitText).toHaveBeenCalledWith("Reconnect failed: offline");
  });

  it("[CLI-MCP-011] reports MCP as not configured without attempting model execution", async () => {
    const f = fixture({ adapter: null });
    await f.executor.submit("/mcp");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("instrMCP not configured"));
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-MODEL-001] renders current and available models", async () => {
    const f = fixture();
    (f.bot.session.modelRegistry.getAvailable as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "model", name: "Model", provider: "provider" },
      { id: "other", name: "Other", provider: "provider" },
    ]);
    await f.executor.submit("/model");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/Current Model[\s\S]*provider\/model[\s\S]*provider\/other/));
  });

  it("[CLI-MODEL-002] switches a provider-qualified model resolved by the registry", async () => {
    const f = fixture();
    const model = { provider: "openai", id: "gpt-5.6-terra" };
    (f.bot.session.modelRegistry.find as ReturnType<typeof vi.fn>).mockReturnValue(model);
    await f.executor.submit("/model openai/gpt-5.6-terra");
    expect(f.bot.session.modelRegistry.find).toHaveBeenCalledWith("openai", "gpt-5.6-terra");
    expect(f.bot.session.setModel).toHaveBeenCalledWith(model);
  });

  it("[CLI-MODEL-003] uses the shared default provider for an unqualified model", async () => {
    const f = fixture();
    const model = { provider: "anthropic", id: "gpt-5.6-terra" };
    (f.bot.session.modelRegistry.find as ReturnType<typeof vi.fn>).mockReturnValue(model);
    await f.executor.submit("/model gpt-5.6-terra");
    expect(f.bot.session.modelRegistry.find).toHaveBeenCalledWith("anthropic", "gpt-5.6-terra");
    expect(f.bot.session.setModel).toHaveBeenCalledWith(model);
  });

  it("[CLI-MODEL-004] rejects a model absent from the registry", async () => {
    const f = fixture();
    await f.executor.submit("/model missing/model");
    expect(f.bot.session.setModel).not.toHaveBeenCalled();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("Model not found: missing/model"));
  });

  it("[CLI-MODEL-005] changes thinking effort on the persistent AgentSession", async () => {
    const f = fixture();
    await f.executor.submit("/model thinking xhigh");
    expect(f.bot.session.setThinkingLevel).toHaveBeenCalledWith("xhigh");
    expect(f.emitState).toHaveBeenCalledOnce();
  });

  it("[CLI-MODEL-006] rejects invalid thinking effort without mutating the session", async () => {
    const f = fixture();
    await f.executor.submit("/model thinking invalid");
    expect(f.bot.session.setThinkingLevel).not.toHaveBeenCalled();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("Invalid thinking level: invalid"));
  });

  it("[CLI-MODEL-007] reports when no current model is selected", async () => {
    const f = fixture({ model: null });
    await f.executor.submit("/model");
    expect(f.emitText).toHaveBeenCalledWith("No model currently selected.");
  });

  it("[CLI-INSTRCFG-001] opens the real Desktop InstrMCP configuration surface", async () => {
    const f = fixture();
    await f.executor.submit("/instrmcp-config");
    expect(f.requestSettings).toHaveBeenCalledExactlyOnceWith("instrmcp");
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-INSTRCFG-002] routes the params alias to identical Desktop settings semantics", async () => {
    const canonical = fixture();
    const alias = fixture();
    await canonical.executor.submit("/instrmcp-config");
    await alias.executor.submit("/params");
    expect(canonical.requestSettings.mock.calls).toEqual(alias.requestSettings.mock.calls);
  });

  it("[CLI-INSTRCFG-003] delegates persisted tool and parameter filters to settings without mutating the Agent", async () => {
    const f = fixture({ adapter: mcpAdapter() });
    await f.executor.submit("/instrmcp-config");
    expect(f.requestSettings).toHaveBeenCalledExactlyOnceWith("instrmcp");
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.emitState).not.toHaveBeenCalled();
  });

  it("[CLI-INDEX-001] renders workspace index status", async () => {
    const idx = indexer();
    const f = fixture({ indexer: idx });
    await f.executor.submit("/index");
    expect(idx.status).toHaveBeenCalledOnce();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/Workspace Index[\s\S]*Files:\*\* 3[\s\S]*Sections:\*\* 7/));
  });

  it("[CLI-INDEX-002] rebuilds the real workspace index surface", async () => {
    const idx = indexer();
    const f = fixture({ indexer: idx });
    await f.executor.submit("/index rebuild");
    expect(idx.reindex).toHaveBeenCalledOnce();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/Rebuilt index: 3 files, 7 sections/));
  });

  it("[CLI-INDEX-003] warns on unknown index subcommand and still shows status", async () => {
    const idx = indexer();
    const f = fixture({ indexer: idx });
    await f.executor.submit("/index unknown");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/Unknown subcommand 'unknown'[\s\S]*Workspace Index/));
  });

  it("[CLI-INDEX-004] reports an unavailable indexer without prompting the model", async () => {
    const f = fixture({ indexer: null });
    await f.executor.submit("/index");
    expect(f.emitText).toHaveBeenCalledWith("Workspace indexer not available.");
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-SEARCH-001] renders search usage when the query is missing", async () => {
    const f = fixture({ indexer: indexer() });
    await f.executor.submit("/search");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("/search <query>"));
  });

  it("[CLI-SEARCH-002] requests at most ten local search results and formats matches", async () => {
    const idx = indexer([{ headingPath: "SOUL > Calibration", startLine: 4, snippet: "<mark>calibration</mark> note", matchedTerms: ["calibration"] }]);
    const f = fixture({ indexer: idx });
    await f.executor.submit("/search calibration");
    expect(idx.search).toHaveBeenCalledWith("calibration", 10);
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/SOUL > Calibration[\s\S]*\*\*calibration\*\*/));
  });

  it("[CLI-SEARCH-003] reports no local search matches", async () => {
    const f = fixture({ indexer: indexer([]) });
    await f.executor.submit("/search no-match");
    expect(f.emitText).toHaveBeenCalledWith("No matches for: no-match");
  });

  it("[CLI-SEARCH-004] reports an unavailable indexer without issuing an Agent turn", async () => {
    const f = fixture({ indexer: null });
    await f.executor.submit("/search calibration");
    expect(f.emitText).toHaveBeenCalledWith("Workspace indexer not available.");
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-LOOP-001] uses LoopController defaults when no iteration count is supplied", async () => {
    const f = fixture();
    await f.executor.submit("/loop inspect station");
    expect(parseLoopCommand("/loop inspect station")).toEqual({ message: "inspect station" });
    expect(f.runLoop).toHaveBeenCalledWith(expect.objectContaining({ firstMessage: "inspect station", maxIterations: undefined }));
  });

  it("[CLI-LOOP-002] forwards an explicit iteration cap", async () => {
    const f = fixture();
    await f.executor.submit("/loop 3 inspect station");
    expect(f.runLoop).toHaveBeenCalledWith(expect.objectContaining({ firstMessage: "inspect station", maxIterations: 3 }));
  });

  it("[CLI-LOOP-003] renders usage and never starts a loop without a prompt", async () => {
    const f = fixture();
    await f.executor.submit("/loop");
    expect(f.runLoop).not.toHaveBeenCalled();
    expect(f.emitText).toHaveBeenCalledWith("Usage: /loop [N] <prompt>");
  });

  it("[CLI-LOOP-004] publishes live iteration state and a terminal reset", async () => {
    const f = fixture();
    await f.executor.submit("/loop 3 inspect station");
    expect(f.setLoopState).toHaveBeenNthCalledWith(1, { active: true, iteration: 0, maxIterations: 3 });
    expect(f.setLoopState).toHaveBeenCalledWith({ active: true, iteration: 1, maxIterations: 3 });
    expect(f.setLoopState).toHaveBeenLastCalledWith({ active: false, iteration: 0, maxIterations: 3 });
  });

  it("[CLI-LOOP-005] Esc aborts the dedicated loop signal instead of the AgentSession", async () => {
    const f = fixture();
    let release!: () => void;
    f.runLoop.mockImplementationOnce(async (input: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => { release = resolve; });
      expect(input.signal.aborted).toBe(true);
      return { stopReason: "aborted", iterations: 0, usage: {}, lastText: "" };
    });
    const running = f.executor.submit("/loop 30 repeat");
    await vi.waitFor(() => expect(f.runLoop).toHaveBeenCalledOnce());
    await f.executor.abort();
    release();
    await running;
    expect(f.abort).not.toHaveBeenCalled();
  });

  it("[CLI-LOOP-006] shared doom-loop policy stops repeated failing calls as blocked", () => {
    const session = new DriverSession();
    session.messages = [
      ...[1, 2, 3].flatMap((id) => [
        { role: "assistant", content: [{ type: "toolCall", id: `call-${id}`, name: "instrmcp", arguments: { tool: "bad", args: {} } }] },
        { role: "toolResult", toolCallId: `call-${id}`, content: [{ type: "text", text: "failed" }], isError: true },
      ]),
    ] as AgentMessage[];
    const policy = buildLoopShouldContinue({
      session: asSession(session),
      hasEndLoopFired: () => false,
      doomLoop: DEFAULT_HOOKS.doomLoop,
    });
    expect(policy({ iteration: 3, usage: { turns: 3, inputTokens: 0, outputTokens: 0, totalTokens: 0, wallClockMs: 0 }, lastText: "" })).toEqual({ continue: false, reason: "blocked" });
  });

  it("[CLI-LOOP-007] ContinuationDriver enforces the hard cap below a requested 999 iterations", async () => {
    const session = new DriverSession();
    const result = await new ContinuationDriver().run({
      session: asSession(session),
      firstMessage: "repeat",
      buildContinuation: () => "continue",
      shouldContinue: () => ({ continue: true }),
      maxIterations: 999,
      hardCap: 2,
    });
    expect(parseLoopCommand("/loop 999 repeat")).toEqual({ maxIterations: 999, message: "repeat" });
    expect(result).toMatchObject({ stopReason: "hard_cap", iterations: 2 });
  });

  it("[CLI-GOAL-001] renders status with no active objective", async () => {
    const f = fixture();
    await f.executor.submit("/goal");
    expect(f.goalController.listQueue).toHaveBeenCalledOnce();
    expect(f.emitText).toHaveBeenCalledWith(expect.stringMatching(/No active goal[\s\S]*Queue \(0\)/));
  });

  it("[CLI-GOAL-002] explicit goal status has the same executable semantics", async () => {
    const implicit = fixture();
    const explicit = fixture();
    await implicit.executor.submit("/goal");
    await explicit.executor.submit("/goal status");
    expect(explicit.emitText.mock.calls).toEqual(implicit.emitText.mock.calls);
  });

  it("[CLI-GOAL-003] starts a bare goal with its exact objective", async () => {
    const f = fixture();
    await f.executor.submit("/goal characterize");
    expect(parseGoalCommand("/goal characterize")).toEqual({ kind: "start", objective: "characterize", turnBudget: undefined });
    expect(f.goalController.startGoal).toHaveBeenCalledWith({ objective: "characterize", budgetLimits: undefined });
    expect(f.goalController.drive).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-004] starts an explicit goal with a turn budget", async () => {
    const f = fixture();
    await f.executor.submit("/goal start characterize --turn-budget 2");
    expect(f.goalController.startGoal).toHaveBeenCalledWith({ objective: "characterize", budgetLimits: { turnBudget: 2 } });
  });

  it("[CLI-GOAL-005] pauses through GoalController and refreshes status", async () => {
    const f = fixture();
    await f.executor.submit("/goal pause");
    expect(f.goalController.pauseGoal).toHaveBeenCalledOnce();
    expect(f.emitState).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-006] resumes through the persistent GoalController", async () => {
    const f = fixture();
    await f.executor.submit("/goal resume");
    expect(f.goalController.resumeAndRun).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-007] cancels the active goal and promotes through GoalController", async () => {
    const f = fixture();
    await f.executor.submit("/goal cancel");
    expect(f.goalController.cancelAndPromote).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-008] skips and promotes through GoalController", async () => {
    const f = fixture();
    await f.executor.submit("/goal skip");
    expect(f.goalController.skip).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-009] delegates free-form budget conversion to exactly one model tool instruction", async () => {
    const f = fixture();
    f.goalController.peekActive.mockReturnValue({ status: "active" });
    await f.executor.submit("/goal budget 100 turns");
    expect(f.prompt).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/100 turns[\s\S]*set_goal_budget tool exactly once/));
  });

  it("[CLI-GOAL-010] renders budget usage when the request is missing", async () => {
    const f = fixture();
    f.goalController.peekActive.mockReturnValue({ status: "active" });
    await f.executor.submit("/goal budget");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("Usage: /goal budget <free text>"));
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-GOAL-011] rejects budget mutation without an active goal", async () => {
    const f = fixture();
    await f.executor.submit("/goal budget 100 turns");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("No active goal"));
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-GOAL-012] lists the queue for the default queue subcommand", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue");
    expect(parseGoalCommand("/goal queue")).toEqual({ kind: "queue-list" });
    expect(f.goalController.listQueue).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-013] lists the queue for the explicit list subcommand", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue list");
    expect(parseGoalCommand("/goal queue list")).toEqual({ kind: "queue-list" });
    expect(f.goalController.listQueue).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-014] enqueues the exact follow-up objective", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue add later");
    expect(f.goalController.enqueue).toHaveBeenCalledWith("later");
  });

  it("[CLI-GOAL-015] removes the exact queued goal ID", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue rm goal-1");
    expect(f.goalController.removeFromQueue).toHaveBeenCalledWith("goal-1");
  });

  it("[CLI-GOAL-016] moves the exact queued goal upward", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue mv goal-1 up");
    expect(f.goalController.reorderQueue).toHaveBeenCalledWith("goal-1", "up");
  });

  it("[CLI-GOAL-017] moves the exact queued goal downward", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue mv goal-1 down");
    expect(f.goalController.reorderQueue).toHaveBeenCalledWith("goal-1", "down");
  });

  it("[CLI-GOAL-018] clears the queue through GoalController", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue clear");
    expect(f.goalController.clearQueue).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-019] unknown queue subcommands fail read-only by listing status", async () => {
    const f = fixture();
    await f.executor.submit("/goal queue unknown");
    expect(parseGoalCommand("/goal queue unknown")).toEqual({ kind: "queue-list" });
    expect(f.goalController.enqueue).not.toHaveBeenCalled();
    expect(f.goalController.listQueue).toHaveBeenCalledOnce();
  });

  it("[CLI-GOAL-020] Esc abort parks the real active goal as resumable paused state", async () => {
    const goalsDir = join(workspaceRoot, "goal-abort");
    const ac = new AbortController();
    const { controller } = goalController(goalsDir, async () => { ac.abort(); });
    controller.startGoal({ objective: "characterize" });
    const result = await controller.runGoal({ signal: ac.signal });
    expect(result.stopReason).toBe("aborted");
    expect(controller.peekActive()).toMatchObject({ objective: "characterize", status: "paused" });
  });

  it("[CLI-GOAL-021] restart persistence demotes active state and resume auto-drains the FIFO queue", async () => {
    const goalsDir = join(workspaceRoot, "goal-restart");
    const { controller, session } = goalController(goalsDir, async (activeController) => {
      const update = activeController.tools.find((tool) => tool.name === "update_goal");
      await update!.execute("complete", { status: "complete" }, undefined, undefined, undefined as never);
    });
    controller.startGoal({ objective: "characterize" });
    controller.enqueue("analyze");
    controller.reload();
    expect(controller.peekActive()).toMatchObject({ objective: "characterize", status: "paused" });
    const final = await controller.resumeAndRun();
    expect(final.stopReason).toBe("model_stop");
    expect(session.promptCount).toBe(2);
    expect(controller.peekActive()).toBeNull();
    expect(controller.listQueue().queue).toEqual([]);
  });

  it("[CLI-EXIT-001] Agent approval requests host exit", async () => {
    const f = fixture();
    f.prompt.mockImplementationOnce(async () => { f.executor.observeTextDelta("**YES EXIT**"); });
    await f.executor.submit("/exit");
    expect(f.requestExit).toHaveBeenCalledOnce();
  });

  it("[CLI-EXIT-002] Agent explanation without approval keeps the host open", async () => {
    const f = fixture();
    f.prompt.mockImplementationOnce(async () => { f.executor.observeTextDelta("Critical finalization is pending."); });
    await f.executor.submit("/exit");
    expect(f.requestExit).not.toHaveBeenCalled();
  });

  it("[CLI-EXIT-003] a second exit during the guard forces host exit", async () => {
    const f = fixture();
    let release!: () => void;
    f.prompt.mockImplementationOnce(async () => new Promise<void>((resolve) => { release = resolve; }));
    const first = f.executor.submit("/exit");
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledOnce());
    await f.executor.submit("/exit");
    release();
    await first;
    expect(f.requestExit).toHaveBeenCalledOnce();
  });

  it("[CLI-EXIT-004] legacy quit alias follows the same guarded exit path", async () => {
    const f = fixture();
    f.prompt.mockImplementationOnce(async () => { f.executor.observeTextDelta("**YES EXIT**"); });
    await f.executor.submit("/quit");
    expect(f.prompt).toHaveBeenCalledWith(expect.stringContaining("**YES EXIT**"));
    expect(f.requestExit).toHaveBeenCalledOnce();
  });

  it("[CLI-EXIT-005] approved exit crosses the command callback boundary used by host Stop finalization", async () => {
    const hostFinalize = vi.fn();
    const f = fixture();
    const executor = new DesktopHarnessCommandExecutor(f.bot, {
      emitText: f.emitText,
      emitState: f.emitState,
      clearView: f.clearView,
      requestSettings: f.requestSettings,
      setLoopState: f.setLoopState,
      requestExit: hostFinalize,
    });
    f.prompt.mockImplementationOnce(async () => { executor.observeTextDelta("**YES EXIT**"); });
    await executor.submit("/exit");
    expect(hostFinalize).toHaveBeenCalledOnce();
  });

  it("[CLI-HARNESS-001] ordinary prompts use the persistent AgentSession", async () => {
    const f = fixture();
    await f.executor.submit("measure the device");
    expect(f.prompt).toHaveBeenCalledExactlyOnceWith("measure the device");
  });

  it("[CLI-HARNESS-002] prompts during an active turn use Session steer", async () => {
    const f = fixture();
    f.executor.setAgentTurnRunning(true);
    await f.executor.submit("adjust the plan");
    expect(f.steer).toHaveBeenCalledExactlyOnceWith("adjust the plan");
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("[CLI-HARNESS-003] ordinary Esc aborts the persistent AgentSession", async () => {
    const f = fixture();
    await f.executor.abort();
    expect(f.abort).toHaveBeenCalledOnce();
  });

  it("[CLI-HARNESS-004] measurement profile keeps coding validation opt-in and omits coding prompt policy", () => {
    const tools = resolveToolsConfig({ profile: "measurement" } as never);
    const prompt = buildQdevBotSystemPrompt({ mode: PromptMode.Full, workspaceDir: workspaceRoot, activeTools: ["read"], mcpToolNames: [], profile: "measurement" });
    expect(tools.patch.validation.enabled).toBe(false);
    expect(prompt).not.toContain("## Coding profile");
    expect(prompt).toContain("Measure carefully");
  });

  it("[CLI-HARNESS-005] coding profile enables validation defaults and injects implement-and-verify guidance", () => {
    const tools = resolveToolsConfig({ profile: "coding" } as never);
    const prompt = buildQdevBotSystemPrompt({ mode: PromptMode.Full, workspaceDir: workspaceRoot, activeTools: ["read", "patch"], mcpToolNames: [], profile: "coding" });
    expect(tools.patch.validation.enabled).toBe(true);
    expect(prompt).toContain("## Coding profile");
    expect(prompt).toMatch(/implement|verification/i);
  });

  it("[CLI-HARNESS-006] the shared doom-loop hook is invoked by loop continuation policy", () => {
    const session = new DriverSession();
    session.messages = [
      ...[1, 2, 3].flatMap((id) => [
        { role: "assistant", content: [{ type: "toolCall", id: `hook-${id}`, name: "bash", arguments: { command: "false" } }] },
        { role: "toolResult", toolCallId: `hook-${id}`, content: [{ type: "text", text: "exit 1" }], isError: true },
      ]),
    ] as AgentMessage[];
    const policy = buildLoopShouldContinue({ session: asSession(session), hasEndLoopFired: () => false, doomLoop: DEFAULT_HOOKS.doomLoop });
    expect(policy({ iteration: 3, usage: { turns: 3, inputTokens: 0, outputTokens: 0, totalTokens: 0, wallClockMs: 0 }, lastText: "" })).toEqual({ continue: false, reason: "blocked" });
  });

  it("[CLI-HARNESS-007] full prompt loading includes real workspace skills", () => {
    const prompt = buildQdevBotSystemPrompt({ mode: PromptMode.Full, workspaceDir: workspaceRoot, activeTools: ["read"], mcpToolNames: [] });
    expect(prompt).toContain("Calibration skill");
    expect(prompt).toContain("Use reference standards");
  });

  it("[CLI-HARNESS-008] prompt composition joins tooling, MCP, skills, and workspace context", () => {
    const prompt = buildQdevBotSystemPrompt({ mode: PromptMode.Full, workspaceDir: workspaceRoot, activeTools: ["read", "instrmcp"], mcpToolNames: ["qcodes_get"] });
    expect(prompt).toMatch(/Available Tools|Tooling/i);
    expect(prompt).toContain("## instrMCP");
    expect(prompt).toContain("Calibration skill");
    expect(prompt).toContain("Measure carefully");
  });

  it("[CLI-HARNESS-009] permission and safety policy distinguishes destructive MCP tools", () => {
    const prompt = buildQdevBotSystemPrompt({
      mode: PromptMode.Full,
      workspaceDir: workspaceRoot,
      activeTools: ["instrmcp"],
      mcpToolNames: ["safe_read", "dangerous_set"],
      mcpAnnotations: new Map([["safe_read", { readOnlyHint: true }], ["dangerous_set", { destructiveHint: true }]]),
      disabledTools: new Set(["disabled_set"]),
    });
    expect(prompt).toContain("Read-only (safe to call freely): safe_read");
    expect(prompt).toContain("Destructive (require user confirmation): dangerous_set");
    expect(prompt).not.toContain("Destructive (require user confirmation): disabled_set");
  });

  it("[CLI-HARNESS-010] compaction thresholds and completion notification use the shared physics-aware instructions", async () => {
    const config = resolveCompactionConfig({ autoThreshold: 88, warningThreshold: 66 });
    const instructions = buildCompactInstructions(workspaceRoot, config, "retain calibration");
    const f = fixture();
    await f.executor.submit("/compact retain calibration");
    expect(config).toMatchObject({ autoThreshold: 88, warningThreshold: 66 });
    expect(instructions).toMatch(/calibration|safety/i);
    expect(f.emitText).toHaveBeenCalledWith("Compaction complete.");
  });

  it("[CLI-HARNESS-011] background completion is emitted and drainable as an Agent follow-up notification", () => {
    const manager = new BackgroundTaskManager();
    const events: Array<{ type: string; task: { toolCallId: string } }> = [];
    manager.subscribe((event) => events.push(event));
    const task = manager.create({ toolCallId: "tool-call-17", toolName: "measure", args: {}, triggerReason: "user" });
    manager.complete(task.id, { value: 1.25 });
    expect(events.map((event) => event.type)).toEqual(["created", "completed"]);
    expect(events[1].task.toolCallId).toBe("tool-call-17");
    expect(manager.drainNotifications()).toEqual([expect.objectContaining({ id: task.id, status: "completed", result: { value: 1.25 } })]);
    expect(manager.drainNotifications()).toEqual([]);
  });

  it("[CLI-HARNESS-012] command executor reads the complete live harness-facing Session field set", async () => {
    const adapter = mcpAdapter();
    const f = fixture({ adapter });
    await f.executor.submit("/context");
    await f.executor.submit("/model");
    await f.executor.submit("/goal");
    expect(f.bot.session.getActiveToolNames).toHaveBeenCalled();
    expect(f.bot.getContextUsage).toHaveBeenCalled();
    expect(adapter.getToolNames).toHaveBeenCalled();
    expect(f.bot.session.modelRegistry.getAvailable).toHaveBeenCalled();
    expect(f.goalController.listQueue).toHaveBeenCalled();
  });

  it("[CLI-HARNESS-013] repeated submissions reuse one persistent Session object", async () => {
    const f = fixture();
    const session = f.bot.session;
    await f.executor.submit("first");
    await f.executor.submit("second");
    expect(f.bot.session).toBe(session);
    expect(f.prompt.mock.calls).toEqual([["first"], ["second"]]);
  });

  it("[CLI-HARNESS-014] unknown slash-like input remains an ordinary Agent prompt", async () => {
    const f = fixture();
    await f.executor.submit("/future-command exact payload");
    expect(f.prompt).toHaveBeenCalledExactlyOnceWith("/future-command exact payload");
  });

  it("[CLI-HARNESS-015] absent InstrMCP adapter executes no Desktop-side MCP operation", async () => {
    const f = fixture({ adapter: null });
    await f.executor.submit("/mcp tools");
    expect(f.emitText).toHaveBeenCalledWith(expect.stringContaining("instrMCP not configured"));
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.emitState).toHaveBeenCalledOnce();
  });
});
