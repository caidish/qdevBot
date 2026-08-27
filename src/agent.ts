/**
 * Pi-Agent SDK session wrapper for qdevBot.
 * Constructs Agent + AgentSession directly with our own tools, system prompt,
 * MCP manager, and event handling — bypassing Pi's createAgentSession().
 */

import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  AuthStorage,
  ModelRegistry,
  convertToLlm,
} from "@earendil-works/pi-coding-agent";

import {
  loadConfig,
  getQdevBotDir,
  getSessionsDir,
  getWorkspaceDir,
  parseModelRef,
  isInitialized,
  resolveAutoRecallConfig,
  resolveBackgroundConfig,
  resolveCompactionConfig,
  resolveHooksConfig,
  resolveToolsConfig,
  resolveLoopConfig,
  resolveGoalConfig,
  resolveRecapConfig,
  resolveProviderApiKey,
  type QdevBotConfig,
  type CompactionConfig,
  type MCPServerConfig,
  type Profile,
} from "./config.js";
import { LoopController } from "./loop/controller.js";
import { GoalController } from "./goal/controller.js";
import { SnapshotMap } from "./tools/internal/snapshots.js";
import { buildQdevBotSystemPrompt, buildStandaloneSystemPrompt, PromptMode } from "./prompts/index.js";
import { createBaseToolsOverride, createCustomTools, createStandaloneTools } from "./tools/index.js";
import {
  DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS,
  InstrMCPAdapter,
} from "./mcp/instrmcp-adapter.js";
import { BackgroundTaskManager } from "./background/manager.js";
import { BackgroundSignal } from "./background/signal.js";
import { MemoryManager } from "./memory/index.js";
import { WorkspaceIndexer } from "./retrieval/index.js";
import { createAutoRecallTransform } from "./memory/auto-recall.js";
import { createDoomLoopTransform } from "./hooks/doom-loop.js";
import { createToolResultPruner, buildCompactInstructions, extractStateFiles, createStateLoaderTransform } from "./compaction/index.js";
import { createPlanningSystem } from "./planning/index.js";
import type { TodoManager } from "./planning/index.js";
import { SubagentRunner } from "./subagent/runner.js";
import { resolveSubagentConfig } from "./config.js";
import { TraceEmitter } from "./telemetry/trace.js";
import { resolveModelFromConfig } from "./model-resolver.js";
import { preserveExactOpenAIThinking } from "./exact-model-payload.js";
import { resolve, dirname, join } from "path";
import { fileURLToPath } from "url";

export interface CreateQdevBotSessionOptions {
  /** Working directory for the agent (default: process.cwd()) */
  cwd?: string;
  /** Session ID for persistence (default: new random session) */
  sessionId?: string;
  /** Resume an existing session file path */
  resumeSession?: string;
  /** Override model (format: "provider/modelId") */
  model?: string;
  /** Desktop uses exact to reject provider/model fallbacks; CLI defaults to compatible. */
  modelResolution?: "compatible" | "exact";
  /** Override thinking level */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  /** Run without persistent state (in-memory session) */
  ephemeral?: boolean;
  /** Prompt mode: Full (all sections) or Sub (no skills/memory/heartbeats) */
  promptMode?: PromptMode;
  /** Agent profile (default: measurement). Coding profile swaps in implement-and-verify guidance. */
  profile?: Profile;
  /** Standalone main exposes only instrMCP, Station onboarding, and safety validation. */
  surface?: "standalone" | "full";
  /** Optional trace emitter — receives doom_loop_detected and reflection_injected events. */
  trace?: TraceEmitter;
  /** Desktop-scoped InstrMCP endpoint override; never persisted to user config. */
  instrMcpConfig?: MCPServerConfig;
  /**
   * Desktop-owned, health-verified InstrMCP adapter. When supplied, the Agent
   * borrows the existing control connection instead of opening a second MCP
   * Session against the same Jupyter kernel.
   */
  instrMcpAdapter?: InstrMCPAdapter;
  /**
   * Instrument access policy. CLI keeps `configured`; Desktop uses `disabled`
   * until its Station health gate passes, then `required` with a frozen endpoint.
   */
  instrumentAccess?: "configured" | "disabled" | "required";
  /** Enable the preloaded live Dashboard publisher in Desktop control kernels. */
  desktopObservability?: boolean;
}

export interface ContextUsageInfo {
  tokens: number;
  contextWindow: number;
  percent: number;
}

export interface QdevBotSession {
  session: AgentSession;
  sessionManager: SessionManager;
  config: QdevBotConfig;
  compactionConfig: CompactionConfig;
  instrMCPAdapter: InstrMCPAdapter | null;
  /** Background task manager — null when background is disabled. */
  bgManager: BackgroundTaskManager | null;
  /** Background signal for Ctrl+B — null when background is disabled. */
  bgSignal: BackgroundSignal | null;
  /** Todo manager for the session todo list. */
  todoManager: TodoManager;
  /** Filesystem-backed categorized memory for live surface status. */
  memoryManager: MemoryManager;
  /** Subagent runner for delegation — null when subagents are disabled. */
  subagentRunner: SubagentRunner | null;
  /** Loop mode controller (Spec 1) — runs the continuation driver for /loop. */
  loopController: LoopController;
  /** Goal mode controller (Spec 2) — durable goals, budgets, queue. */
  goalController: GoalController;
  /** Workspace search indexer — null when workspace dir is unavailable. */
  workspaceIndexer: WorkspaceIndexer | null;
  /** Get the workspace indexer (lazy access for slash commands). */
  getWorkspaceIndexer: () => WorkspaceIndexer | null;
  /** Absolute path to the workspace directory (used by TUI for plan-file display). */
  workspaceDir: string;
  /** Get current context window usage. Returns undefined if not available. */
  getContextUsage: () => ContextUsageInfo | undefined;
  /** Manually compact the session with physics-aware instructions. */
  compact: (userInstructions?: string) => Promise<void>;
  /** Dispose all resources (session, MCP adapter, background tasks). */
  dispose: () => Promise<void>;
  /** Trace emitter (if provided) — for downstream consumers. */
  trace?: TraceEmitter;
}

/** Resolve a persisted Pi-Agent session ID to its JSONL file. */
export async function resolveSessionFileById(sessionId: string, cwd: string): Promise<string> {
  const normalizedId = sessionId.trim();
  if (!normalizedId) throw new Error("Session ID must be non-empty.");

  const sessionsDir = getSessionsDir();
  const matches = (await SessionManager.list(cwd, sessionsDir))
    .filter((session) => session.id === normalizedId);
  if (matches.length === 0) {
    throw new Error(
      `Session '${normalizedId}' was not found in ${sessionsDir}. ` +
      "Use a session ID from an existing ~/.qdevbot/sessions/*.jsonl file.",
    );
  }
  if (matches.length > 1) {
    throw new Error(`Session ID '${normalizedId}' is ambiguous in ${sessionsDir}.`);
  }
  return matches[0].path;
}

/**
 * Create a qdevBot agent session with direct AgentSession construction.
 * Uses baseToolsOverride to replace Pi's default tools,
 * builds our own system prompt, and initializes InstrMCP.
 */
export async function createQdevBotSession(
  opts: CreateQdevBotSessionOptions = {}
): Promise<QdevBotSession> {
  const cwd = opts.cwd || process.cwd();
  const agentDir = getQdevBotDir();
  const config = loadConfig();
  const standalone = opts.surface === "standalone";
  const mode = opts.promptMode ?? PromptMode.Full;
  const compactionConfig = resolveCompactionConfig(config.compaction);

  if (!opts.ephemeral && !isInitialized()) {
    throw new Error(
      "qdevBot not initialized. Run 'qdevbot onboard' first to set up ~/.qdevbot/"
    );
  }

  // --- Session & Settings Managers ---
  let sessionManager: SessionManager;
  if (opts.ephemeral) {
    sessionManager = SessionManager.inMemory(cwd);
  } else if (opts.resumeSession) {
    sessionManager = SessionManager.open(opts.resumeSession, getSessionsDir());
  } else if (opts.sessionId) {
    const sessionFile = await resolveSessionFileById(opts.sessionId, cwd);
    sessionManager = SessionManager.open(sessionFile, getSessionsDir());
  } else {
    sessionManager = SessionManager.create(cwd, getSessionsDir());
  }

  const settingsManager = opts.ephemeral
    ? SettingsManager.inMemory({
        defaultThinkingLevel: opts.thinkingLevel || config.agent.thinkingLevel,
      })
    : SettingsManager.create(cwd, agentDir);

  // --- Auth & Model Registry ---
  const authStorage = opts.ephemeral
    ? AuthStorage.inMemory()
    : AuthStorage.create(`${agentDir}/auth.json`);

  const modelRegistry = opts.ephemeral
    ? ModelRegistry.inMemory(authStorage)
    : ModelRegistry.create(authStorage, `${agentDir}/models.json`);

  const modelRef = opts.model || config.agent.defaultModel;
  const { provider, modelId } = parseModelRef(modelRef);
  const resolvedProviderKeys = new Map<string, string>();
  for (const [providerName, providerConfig] of Object.entries(
    config.models.providers
  )) {
    let apiKey: string | undefined;
    try {
      apiKey = resolveProviderApiKey(providerName, providerConfig);
    } catch (error) {
      if (providerName === provider) throw error;
      continue;
    }
    if (apiKey) resolvedProviderKeys.set(providerName, apiKey);
    modelRegistry.registerProvider(providerName, {
      baseUrl: providerConfig.baseUrl,
      apiKey,
      api: providerConfig.api as "anthropic-messages",
      models: providerConfig.models,
    });
  }

  const configApiKeyResolver = async (_prov: string): Promise<string | undefined> => {
    const exact = resolvedProviderKeys.get(_prov);
    if (exact) return exact;
    return resolvedProviderKeys.values().next().value;
  };

  // --- Resolve model from config providers first (correct baseUrl + apiKey) ---
  const modelResolution = opts.modelResolution ?? "compatible";
  let model = resolveModelFromConfig(modelRegistry, config, provider, modelId, modelResolution);
  if (modelResolution === "exact" && !model) {
    throw new Error(`Exact model ${provider}/${modelId} is not configured and available; fallback is disabled for Desktop Sessions.`);
  }

  // Ensure authStorage has the API key for the model's provider name
  if (model && !authStorage.hasAuth(model.provider)) {
    if (modelResolution === "exact") {
      throw new Error(`Exact model provider ${model.provider} has no configured credential; cross-provider credential fallback is disabled.`);
    }
    const firstKey = await configApiKeyResolver(model.provider);
    if (firstKey) {
      authStorage.setRuntimeApiKey(model.provider, firstKey);
    }
  }

  // --- InstrMCP Adapter (eager connection) ---
  let instrMCPAdapter: InstrMCPAdapter | null = null;
  const instrumentAccess = opts.instrumentAccess ?? "configured";
  if (instrumentAccess === "required" && !opts.instrMcpConfig && !opts.instrMcpAdapter) {
    throw new Error("Instrument access is required but no health-verified Desktop InstrMCP endpoint was provided.");
  }
  const mcpConfig = instrumentAccess === "disabled"
    ? undefined
    : opts.instrMcpConfig ?? (instrumentAccess === "configured" ? config.mcp?.instrMCP : undefined);
  const borrowedInstrMCPAdapter = opts.instrMcpAdapter !== undefined;
  if (opts.instrMcpAdapter) {
    if (!opts.instrMcpAdapter.isConnected()) {
      throw new Error("The health-verified Desktop InstrMCP connection is no longer active.");
    }
    instrMCPAdapter = opts.instrMcpAdapter;
  } else if (mcpConfig && (mcpConfig.url || mcpConfig.command)) {
    instrMCPAdapter = new InstrMCPAdapter(mcpConfig, {
      additionalDisabledTools: instrumentAccess === "required"
        ? DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS
        : undefined,
    });
    try {
      await instrMCPAdapter.connect();
    } catch (err: any) {
      if (instrumentAccess === "required") {
        await instrMCPAdapter.disconnect().catch(() => {});
        throw new Error(`Health-verified InstrMCP endpoint could not be attached to the Desktop Agent: ${err.message}`);
      }
      // CLI configured mode retains its existing offline degradation.
      console.error(`instrMCP: ${err.message}`);
    }
  }

  // --- Workspace directory ---
  const workspaceDir = opts.ephemeral
    ? getDefaultWorkspaceTemplate()
    : getWorkspaceDir();

  // --- Background tool execution ---
  const bgSettings = resolveBackgroundConfig(config);
  let bgManager: BackgroundTaskManager | null = null;
  let bgSignal: BackgroundSignal | null = null;
  let bgConfig: import("./tools/index.js").BackgroundWrapConfig | undefined;

  if (!standalone && bgSettings.enabled) {
    bgManager = new BackgroundTaskManager();
    bgSignal = new BackgroundSignal();
    bgConfig = {
      manager: bgManager,
      signal: bgSignal,
      instrMcpTimeoutMs: bgSettings.instrMcpTimeoutMs,
      bashTimeoutMs: bgSettings.bashTimeoutMs,
      delegateTimeoutMs: bgSettings.delegateTimeoutMs,
      enabled: true,
    };
  }

  // --- Build our tools ---
  const memoryDir = `${workspaceDir}/memory`;
  const memoryManager = new MemoryManager(memoryDir);
  let workspaceIndexer: WorkspaceIndexer | null = null;
  if (!standalone) {
    try {
      workspaceIndexer = new WorkspaceIndexer(workspaceDir, opts.trace);
    } catch (err: any) {
      console.warn(`[retrieval] indexer unavailable: ${err.message}`);
    }
  }
  const planning = createPlanningSystem({
    workspaceDir,
    config: { pendingReminderEnabled: true },
    persistence: opts.ephemeral ? undefined : {
      sessionId: sessionManager.getSessionId(),
      todosDir: join(agentDir, "todos"),
    },
  });
  const todoManager = planning.manager;

  // --- Subagent runner ---
  const subagentConfig = resolveSubagentConfig(config);
  let subagentRunner: SubagentRunner | null = null;
  let delegateOrchestrator: import("./subagent/orchestrator.js").DelegateOrchestrator | null = null;
  if (!standalone && subagentConfig.enabled) {
    subagentRunner = new SubagentRunner({
      config,
      subagentConfig,
      workspaceDir,
      parentAdapter: instrMCPAdapter,
      // Desktop control Sessions must not create another MCP connection from
      // an own-readwrite subagent. They inherit the same reviewed parent
      // adapter instead.
      mcpConfig: instrumentAccess === "disabled" || borrowedInstrMCPAdapter ? undefined : mcpConfig,
      memoryManager,
      indexer: workspaceIndexer,
      modelRegistry,
      authStorage,
      getApiKey: configApiKeyResolver,
    });
    const { DelegateOrchestrator } = await import("./subagent/orchestrator.js");
    delegateOrchestrator = new DelegateOrchestrator(subagentRunner, opts.trace);
  }

  const profile: "measurement" | "coding" = opts.profile ?? config.profile ?? "measurement";
  const toolsConfig = resolveToolsConfig({ ...config, profile });
  const hooksConfig = resolveHooksConfig(config);
  const snapshots = new SnapshotMap();
  const baseToolsOverride = standalone
    ? {}
    : createBaseToolsOverride(cwd, toolsConfig, hooksConfig, bgConfig, opts.trace);

  // Loop + goal mode controllers (Spec 1 + 2) — created before the session so
  // their tools (end_loop / update_goal) can be registered; the session is
  // attached below. The goal store is created lazily, keyed by session id.
  const loopConfig = resolveLoopConfig(config);
  const loopController = new LoopController({
    loopConfig,
    doomLoop: hooksConfig.doomLoop,
  });
  const goalController = new GoalController({
    goalConfig: resolveGoalConfig(config),
    loopConfig,
    recapConfig: resolveRecapConfig(config),
  });

  const customTools = standalone
    ? createStandaloneTools(instrMCPAdapter)
    : [
      ...createCustomTools(
      cwd,
      toolsConfig,
      hooksConfig,
      snapshots,
      instrMCPAdapter,
      memoryManager,
      workspaceIndexer,
      bgConfig,
      delegateOrchestrator,
      subagentRunner?.getRoles() ?? null,
      planning.tools,
      opts.trace,
      instrumentAccess !== "disabled",
    ),
      ...loopController.tools,
      ...goalController.tools,
    ];
  const activeToolNames = standalone
    ? customTools.map((tool) => tool.name)
    : Object.keys(baseToolsOverride);

  // --- Build our system prompt ---

  const promptContext = {
    mode,
    workspaceDir,
    activeTools: activeToolNames,
    mcpToolNames: instrMCPAdapter?.getToolNames() ?? [],
    mcpToolSchemas: instrMCPAdapter?.getTools() ?? [],
    mcpInstrumentInventory: instrMCPAdapter?.getInstrumentInventory() ?? [],
    mcpAnnotations: instrMCPAdapter?.getAnnotations(),
    disabledTools: instrMCPAdapter ? new Set(instrMCPAdapter.getDisabledTools()) : undefined,
    hasDelegate: subagentRunner !== null,
    profile,
    desktopObservability: opts.desktopObservability,
  };
  const systemPrompt = standalone
    ? buildStandaloneSystemPrompt(promptContext)
    : buildQdevBotSystemPrompt(promptContext);

  // --- Resource Loader (injects our prompt) ---
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    systemPrompt,
    noExtensions: standalone || opts.ephemeral,
    noSkills: true, // Skills loaded via workspace context
    noPromptTemplates: standalone || opts.ephemeral,
    noThemes: standalone || opts.ephemeral,
  });
  await resourceLoader.reload();

  // --- Core Agent (LLM loop engine) ---
  const thinkingLevel = opts.thinkingLevel || config.agent.thinkingLevel;
  const autoRecallConfig = resolveAutoRecallConfig(config);

  // --- Compose transformContext: pruner → state-loader → auto-recall → pending-todos → doom-loop ---
  // NOTE: the active-goal reminder is NOT a phase here. It is injected once per
  // continuation turn at the boundary (GoalController appends it to the message
  // that leads each turn), not per internal step — matching kimi-code's
  // boundary cadence, which preserves prompt caching and avoids recap churn.
  const doomLoop = createDoomLoopTransform(hooksConfig.doomLoop, opts.trace);
  const pruner = createToolResultPruner(compactionConfig.toolResultPruning, opts.trace);
  const stateLoader = createStateLoaderTransform(workspaceDir);
  const autoRecall = createAutoRecallTransform(memoryManager, autoRecallConfig);
  const pendingTodos = planning.transform;

  const fullTransformContext = async (messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> => {
    // Phase 1: prune old large tool results
    const pruned = pruner(messages);
    // Phase 2: inject compaction state files
    const withState = stateLoader(pruned);
    // Phase 3: inject auto-recalled memories
    const withMem = await autoRecall(withState, signal);
    // Phase 4: inject pending-todos reminder
    const withTodos = pendingTodos(withMem);
    // Phase 5: doom-loop detection (runs last so its synthetic reminder
    // doesn't contaminate auto-recall or pending-todos with off-topic text)
    return await doomLoop(withTodos);
  };
  const transformContext = standalone
    ? async (messages: AgentMessage[]): Promise<AgentMessage[]> => messages
    : fullTransformContext;

  const agent = new Agent({
    initialState: {
      model: model || undefined,
      thinkingLevel,
    },
    convertToLlm,
    getApiKey: configApiKeyResolver,
    transformContext,
    onPayload: opts.modelResolution === "exact" && model
      ? (payload, requestModel) => preserveExactOpenAIThinking(payload, requestModel, {
          provider: model.provider,
          modelId: model.id,
          thinkingLevel,
        })
      : undefined,
  });

  // --- AgentSession with our tools ---
  const session = new AgentSession({
    agent,
    baseToolsOverride,
    customTools,
    resourceLoader,
    sessionManager,
    settingsManager,
    modelRegistry,
    initialActiveToolNames: activeToolNames,
    allowedToolNames: standalone ? activeToolNames : undefined,
    cwd,
  });

  // --- Disable SDK auto-compaction (we manage it ourselves) ---
  session.setAutoCompactionEnabled(false);

  // --- Attach the session to the mode controllers (Spec 1 + 2) ---
  loopController.attachSession(session);
  goalController.attachSession(session);

  // --- Context usage helper ---
  function getContextUsage(): ContextUsageInfo | undefined {
    const usage = session.getContextUsage();
    if (!usage) return undefined;
    return { tokens: usage.tokens ?? 0, contextWindow: usage.contextWindow, percent: usage.percent ?? 0 };
  }

  // --- Manual compact helper ---
  async function compactSession(userInstructions?: string): Promise<void> {
    const instructions = buildCompactInstructions(workspaceDir, compactionConfig, userInstructions);
    const result = await session.compact(instructions);
    // Extract structured state files from the compaction summary
    if (result?.summary) {
      extractStateFiles(result.summary, workspaceDir, { includeLegacyTodos: false });
    }
  }

  // --- Dispose function ---
  async function dispose(): Promise<void> {
    session.dispose();
    if (bgManager) bgManager.dispose();
    if (bgSignal) bgSignal.dispose();
    if (workspaceIndexer) workspaceIndexer.close();
    if (instrMCPAdapter && !borrowedInstrMCPAdapter) {
      await instrMCPAdapter.disconnect();
    }
  }

  return {
    session,
    sessionManager,
    config,
    compactionConfig,
    instrMCPAdapter,
    bgManager,
    bgSignal,
    todoManager,
    memoryManager,
    subagentRunner,
    loopController,
    goalController,
    workspaceDir,
    workspaceIndexer,
    getWorkspaceIndexer: () => workspaceIndexer,
    getContextUsage,
    compact: compactSession,
    dispose,
    trace: opts.trace,
  };
}


/**
 * Get path to the default workspace template bundled with the package.
 */
function getDefaultWorkspaceTemplate(): string {
  const __dirname_resolved = dirname(fileURLToPath(import.meta.url));
  return resolve(__dirname_resolved, "..", "workspace");
}

export { AgentSession, SessionManager };
