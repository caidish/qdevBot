/**
 * SubagentRunner — core orchestration for subagent delegation.
 * Creates an ephemeral Agent + AgentSession per call with role-scoped tools,
 * captures results via submit_result tool callback, and saves transcripts.
 */

import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  ModelRegistry,
  AuthStorage,
  convertToLlm,
} from "@earendil-works/pi-coding-agent";

import type { QdevBotConfig, MCPServerConfig } from "../config.js";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { MemoryManager } from "../memory/index.js";
import type { WorkspaceIndexer } from "../retrieval/index.js";
import { createToolResultPruner } from "../compaction/index.js";
import { parseModelRef, resolveToolsConfig, resolveHooksConfig } from "../config.js";
import { resolveModelFromConfig } from "../model-resolver.js";
import { resolveRoleConfig, loadRoles } from "./role-registry.js";
import { createSubagentTools } from "./tool-factory.js";
import { buildSubagentPrompt, buildTaskMessage, type SubagentPromptMCPContext } from "./prompt-builder.js";
import { TranscriptLogger } from "./transcript.js";
import type {
  SubagentRole,
  SubagentResult,
  SubagentRunOptions,
  SubagentConfig,
  RoleConfig,
} from "./types.js";
import type { SubmitResultPayload } from "../tools/submit-result.js";
import { randomUUID } from "node:crypto";

export interface SubagentRunnerDeps {
  config: QdevBotConfig;
  subagentConfig: SubagentConfig;
  workspaceDir: string;
  parentAdapter: InstrMCPAdapter | null;
  mcpConfig?: MCPServerConfig;
  memoryManager: MemoryManager;
  indexer: WorkspaceIndexer | null;
  modelRegistry: ModelRegistry;
  authStorage: AuthStorage;
  getApiKey: (provider: string) => Promise<string | undefined>;
}

export interface ActiveSubagentRun {
  id: string;
  role: string;
  task: string;
  status: "running";
  startedAt: number;
}

export class SubagentRunner {
  private deps: SubagentRunnerDeps;
  private loadedRoles: Map<string, RoleConfig>;
  private readonly activeRuns = new Map<string, ActiveSubagentRun>();
  private readonly activeRunControllers = new Map<string, AbortController>();
  private readonly activityListeners = new Set<() => void>();

  constructor(deps: SubagentRunnerDeps) {
    this.deps = deps;
    const { roles, warnings } = loadRoles(deps.workspaceDir);
    this.loadedRoles = roles;
    for (const w of warnings) {
      // eslint-disable-next-line no-console
      console.warn(`[subagent] ${w}`);
    }
  }

  /** Get the loaded role map (used by DelegateOrchestrator and delegate tool). */
  getRoles(): Map<string, RoleConfig> {
    return new Map(this.loadedRoles);
  }

  getActiveRuns(): ActiveSubagentRun[] {
    return [...this.activeRuns.values()].map((run) => ({ ...run }));
  }

  subscribeActivity(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  /**
   * Requests cancellation of every currently active subagent and waits until
   * each captured run has left the authoritative active-run map. A timed-out
   * run is reported as remaining; callers must not describe it as stopped.
   */
  async abortAll(timeoutMs = 5_000): Promise<{ requestedIds: string[]; remainingIds: string[] }> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new Error("Subagent abort timeout must be between 1 and 60000 milliseconds.");
    }
    const requestedIds = [...this.activeRuns.keys()];
    if (requestedIds.length === 0) return { requestedIds, remainingIds: [] };
    const pending = () => requestedIds.filter((id) => this.activeRuns.has(id));
    for (const id of requestedIds) {
      this.activeRunControllers.get(id)?.abort(new Error("QDevBot graceful stop cancelled the subagent run."));
    }
    if (pending().length === 0) return { requestedIds, remainingIds: [] };
    await new Promise<void>((resolvePromise) => {
      let settled = false;
      let unsubscribe = () => {};
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolvePromise();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      unsubscribe = this.subscribeActivity(() => {
        if (pending().length === 0) finish();
      });
      if (pending().length === 0) finish();
    });
    return { requestedIds, remainingIds: pending() };
  }

  /**
   * Run a subagent with the specified role and task.
   * Creates an ephemeral Agent+Session, runs to completion, and returns structured results.
   */
  async run(options: SubagentRunOptions): Promise<SubagentResult> {
    const id = randomUUID();
    const controller = new AbortController();
    this.activeRunControllers.set(id, controller);
    this.activeRuns.set(id, {
      id,
      role: options.role,
      task: options.task,
      status: "running",
      startedAt: Date.now(),
    });
    this.emitActivity();
    try {
      return await this.runInternal(options, controller.signal);
    } finally {
      this.activeRunControllers.delete(id);
      this.activeRuns.delete(id);
      this.emitActivity();
    }
  }

  private async runInternal(options: SubagentRunOptions, ownerSignal: AbortSignal): Promise<SubagentResult> {
    const { role, task, context, roleOverrides } = options;
    const { config, subagentConfig, workspaceDir, parentAdapter, mcpConfig, memoryManager, indexer, modelRegistry, authStorage, getApiKey } = this.deps;

    // 1. Resolve role config (from frontmatter or KNOWN_DEFAULT_ROLES fallback)
    const roleConfig = resolveRoleConfig(role, this.loadedRoles, subagentConfig.roles, roleOverrides);
    if (!roleConfig) {
      return {
        role,
        task,
        status: "error",
        findings: [],
        warnings: [],
        dataPaths: [],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
        transcriptPath: "",
        errorMessage: `Unknown role: ${role}. Loaded roles: ${[...this.loadedRoles.keys()].join(", ")}`,
      };
    }

    // 2. Result capture via callback (first-wins: ignore subsequent calls)
    let capturedResult: SubmitResultPayload | null = null;
    const resultCallback = (payload: SubmitResultPayload): void => {
      if (!capturedResult) capturedResult = payload;
    };

    // 3. Create role-scoped tools
    const toolSet = await createSubagentTools(roleConfig, {
      cwd: process.cwd(),
      parentAdapter,
      mcpConfig,
      memoryManager,
      indexer,
      resultCallback,
      workspaceDir,
      toolsConfig: resolveToolsConfig(config),
      hooksConfig: resolveHooksConfig(config),
    });

    // 4. Transcript logger
    const transcript = new TranscriptLogger(
      role,
      task,
      subagentConfig.logDir,
      subagentConfig.maxLogFiles,
    );

    // 5. Token usage tracking
    const tokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };

    // 6. Budget enforcement — uses session.abort() to stop the running agent
    let budgetExceeded = false;

    // Session declared outside try for proper cleanup in finally
    let session: AgentSession | null = null;
    let ownerAbortListener: (() => void) | null = null;

    try {
      // 7. Build system prompt
      const mcpPromptAdapter = roleConfig.mcpAccess === "own-readwrite" ? toolSet.ownAdapter : parentAdapter;
      const systemPrompt = buildSubagentPrompt(
        roleConfig,
        workspaceDir,
        task,
        context,
        buildSubagentMCPContext(mcpPromptAdapter),
      );

      // 8. Create ephemeral session + settings managers
      const sessionManager = SessionManager.inMemory(process.cwd());
      type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
      const thinkingLevel = (roleConfig.thinkingLevel || config.agent.thinkingLevel) as ThinkingLevel;
      const settingsManager = SettingsManager.inMemory({
        defaultThinkingLevel: thinkingLevel,
      });

      // 9. Resolve model (use role override or parent default)
      //    Uses shared 5-step resolution to support custom providers (e.g. custom-anthropic)
      const modelRef = roleConfig.model || config.agent.defaultModel;
      const { provider, modelId } = parseModelRef(modelRef);
      const model = resolveModelFromConfig(modelRegistry, config, provider, modelId);

      // Auth fallback (best-effort): ensure authStorage has the API key for the resolved model's provider.
      // getApiKey callback is the primary auth path; this just pre-populates authStorage.
      try {
        if (model && !authStorage.hasAuth(model.provider)) {
          const firstKey = Object.values(config.models.providers).find(p => p.apiKey)?.apiKey;
          if (firstKey) {
            authStorage.setRuntimeApiKey(model.provider, firstKey);
          }
        }
      } catch {
        // authStorage may not support hasAuth (e.g., minimal mock in tests)
      }

      // 10. Create Agent with toolResultPruner only (no auto-recall, no state loader)
      const pruner = createToolResultPruner({ enabled: true, keepRecentResults: 3, minResultSizeBytes: 500, neverPruneTools: ["safety_check"] });
      const transformContext = async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
        return pruner(messages);
      };

      const agent = new Agent({
        initialState: {
          model: model || undefined,
          thinkingLevel,
        },
        convertToLlm,
        getApiKey,
        transformContext,
      });

      // 11. Resource loader with our subagent system prompt
      const resourceLoader = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir: process.cwd(), // Not used for subagent
        settingsManager,
        systemPrompt,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
      });
      await resourceLoader.reload();

      // 12. Create AgentSession
      const activeToolNames = Object.keys(toolSet.baseToolsOverride);
      session = new AgentSession({
        agent,
        baseToolsOverride: toolSet.baseToolsOverride,
        customTools: toolSet.customTools,
        resourceLoader,
        sessionManager,
        settingsManager,
        modelRegistry,
        initialActiveToolNames: activeToolNames,
        cwd: process.cwd(),
      });

      // Disable auto-compaction for subagent
      session.setAutoCompactionEnabled(false);
      ownerAbortListener = () => {
        if (session) void Promise.resolve(session.abort()).catch(() => {});
      };
      if (ownerSignal.aborted) ownerAbortListener();
      else ownerSignal.addEventListener("abort", ownerAbortListener, { once: true });

      // 13. Subscribe for transcript capture + token counting + budget enforcement
      session.subscribe((event) => {
        switch (event.type) {
          case "turn_start":
            tokenUsage.turns++;
            // Turn budget check — abort the session to enforce the limit
            if (tokenUsage.turns >= roleConfig.maxTurns && !budgetExceeded) {
              budgetExceeded = true;
              session!.abort();
            }
            break;
          case "turn_end": {
            // Token budget check on turn boundary
            const usage = session?.getContextUsage();
            if (usage) {
              const t = usage.tokens ?? 0;
              tokenUsage.inputTokens = t;
              tokenUsage.totalTokens = t;
              if (t >= roleConfig.maxTokens && !budgetExceeded) {
                budgetExceeded = true;
                session!.abort();
              }
            }
            break;
          }
          case "message_update": {
            const ame = event.assistantMessageEvent;
            // Track output tokens from usage updates
            if ("partial" in ame && (ame as any).partial?.usage) {
              const u = (ame as any).partial.usage;
              if (u.output) tokenUsage.outputTokens = u.output;
              if (u.totalTokens) tokenUsage.totalTokens = u.totalTokens;
              // Token budget check during streaming
              if (u.totalTokens && u.totalTokens >= roleConfig.maxTokens && !budgetExceeded) {
                budgetExceeded = true;
                session!.abort();
              }
            }
            break;
          }
          case "tool_execution_start":
            transcript.logToolCall(event.toolName, event.args);
            break;
          case "tool_execution_end":
            transcript.logToolResult(event.toolName, JSON.stringify(event.result));
            break;
        }
      });

      // 14. Send task message — blocks until done or budget exceeded
      const taskMessage = buildTaskMessage(task, context);
      transcript.logUser(taskMessage);

      await session.prompt(taskMessage);

      // 15. Capture final token usage from context
      const ctxUsage = session.getContextUsage();
      if (ctxUsage) {
        const t = ctxUsage.tokens ?? 0;
        tokenUsage.inputTokens = t;
        tokenUsage.totalTokens = t;
      }

      // 15b. Budget enforcement post-prompt check:
      // session.abort() resolves prompt() normally (doesn't throw),
      // so we must check here if budget was exceeded without a result.
      if (budgetExceeded && !capturedResult) {
        const budgetType = tokenUsage.turns >= roleConfig.maxTurns ? "turn" : "token";
        capturedResult = {
          status: "partial",
          findings: [`Subagent ${budgetType} budget exceeded after ${tokenUsage.turns} turns / ${tokenUsage.totalTokens} tokens.`],
          warnings: [`Budget limit reached (${budgetType}). Results may be incomplete.`],
          dataPaths: [],
        };
      }

    } catch (err) {
      // Handle errors gracefully — budget abort is an expected path
      if (budgetExceeded) {
        if (!capturedResult) {
          const budgetType = tokenUsage.turns >= roleConfig.maxTurns ? "turn" : "token";
          capturedResult = {
            status: "partial",
            findings: [`Subagent ${budgetType} budget exceeded after ${tokenUsage.turns} turns / ${tokenUsage.totalTokens} tokens.`],
            warnings: [`Budget limit reached (${budgetType}). Results may be incomplete.`],
            dataPaths: [],
          };
        }
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        if (!capturedResult) {
          capturedResult = {
            status: "error",
            findings: [],
            warnings: [],
            dataPaths: [],
            errorMessage: errorMsg,
          };
        }
      }
    } finally {
      if (ownerAbortListener) ownerSignal.removeEventListener("abort", ownerAbortListener);
      // 16. Dispose session
      if (session) {
        try { session.dispose(); } catch { /* ignore */ }
      }

      // 17. Dispose own MCP adapter (Worker only)
      if (toolSet.ownAdapter) {
        try {
          await toolSet.ownAdapter.disconnect();
        } catch {
          // Ignore cleanup errors
        }
      }
    }

    // 18. Save transcript
    const transcriptPath = transcript.save();

    // 19. Build final result
    if (capturedResult) {
      return {
        role,
        task,
        status: capturedResult.status,
        findings: capturedResult.findings,
        warnings: capturedResult.warnings,
        dataPaths: capturedResult.dataPaths,
        tokenUsage,
        transcriptPath,
        errorMessage: capturedResult.errorMessage,
      };
    }

    // Fallback: submit_result was never called
    return {
      role,
      task,
      status: "partial",
      findings: [`Subagent did not call submit_result. See transcript: ${transcriptPath}`],
      warnings: ["submit_result tool was not called — result may be incomplete"],
      dataPaths: [],
      tokenUsage,
      transcriptPath,
    };
  }

  private emitActivity(): void {
    for (const listener of this.activityListeners) listener();
  }
}

function buildSubagentMCPContext(adapter: InstrMCPAdapter | null): SubagentPromptMCPContext | undefined {
  if (!adapter) return undefined;
  const maybeAdapter = adapter as InstrMCPAdapter & {
    getToolNames?: () => string[];
    getTools?: () => ReturnType<InstrMCPAdapter["getTools"]>;
    getInstrumentInventory?: () => ReturnType<InstrMCPAdapter["getInstrumentInventory"]>;
    getAnnotations?: () => Map<string, import("../mcp/types.js").ToolAnnotations>;
    getDisabledTools?: () => string[];
  };
  return {
    mcpToolNames: typeof maybeAdapter.getToolNames === "function" ? maybeAdapter.getToolNames() : [],
    mcpToolSchemas: typeof maybeAdapter.getTools === "function" ? maybeAdapter.getTools() : [],
    mcpInstrumentInventory: typeof maybeAdapter.getInstrumentInventory === "function"
      ? maybeAdapter.getInstrumentInventory()
      : [],
    mcpAnnotations: typeof maybeAdapter.getAnnotations === "function" ? maybeAdapter.getAnnotations() : undefined,
    disabledTools: typeof maybeAdapter.getDisabledTools === "function"
      ? new Set(maybeAdapter.getDisabledTools())
      : undefined,
  };
}
