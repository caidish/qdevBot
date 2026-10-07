/**
 * Pi-Agent SDK session wrapper for qdevBot.
 * Constructs Agent + AgentSession directly with our own tools, system prompt,
 * MCP manager, and event handling — bypassing Pi's createAgentSession().
 */

import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  AgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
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
import { resolveSubagentConfig, resolveProviderApiKey } from "./config.js";
import { TraceEmitter } from "./telemetry/trace.js";
import { firstConfiguredProviderApiKey, registerConfiguredProviders, resolveModelFromConfig } from "./model-resolver.js";
import { preserveExactOpenAIThinking } from "./exact-model-payload.js";
import { persistSessionFileImmediately } from "./session-file-persistence.js";
import { resolve, dirname, join } from "path";
import { fileURLToPath } from "url";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";

export interface CreateQdevBotSessionOptions {
  /** Working directory for the agent (default: process.cwd()) */
  cwd?: string;
  /** Resume a persisted session by ID, unique ID prefix, file name, or path (default: new random session) */
  sessionId?: string;
  /** Treat cwd as an explicit --cwd override when resuming a persisted session. */
  cwdOverride?: boolean;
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
  /** Agent surface. The standalone surface exposes only instrument tools. */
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
  /** Persist even a zero-turn Session so Desktop can resume it after restart. */
  persistSessionImmediately?: boolean;
}

export interface ContextUsageInfo {
  tokens: number;
  contextWindow: number;
  percent: number;
}

export interface QdevBotSession {
  session: AgentSession;
  modelRegistry: ModelRegistry;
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

export interface ResolvedSessionFile {
  path: string;
  recordedCwd: string;
}

function readSessionHeader(path: string): { id: string; cwd: string } {
  const firstLine = readFileSync(path, "utf8").split(/\r?\n/, 1)[0];
  const header = JSON.parse(firstLine) as { type?: unknown; id?: unknown; cwd?: unknown };
  if (header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string" || !header.cwd) {
    throw new Error(`Session file '${path}' has an invalid session header.`);
  }
  return { id: header.id, cwd: resolve(header.cwd) };
}

function canonicalCwd(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function sameCwd(left: string, right: string): boolean {
  const a = canonicalCwd(left);
  const b = canonicalCwd(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export async function resolveSessionFileById(sessionId: string, cwd = process.cwd()): Promise<string> {
  return (await resolveSessionReference(sessionId, cwd)).path;
}

export async function resolveSessionReference(sessionId: string, _cwd = process.cwd()): Promise<ResolvedSessionFile> {
  const normalizedId = sessionId.trim();
  if (!normalizedId) throw new Error("Session ID must be non-empty.");

  const sessionsDir = getSessionsDir();
  // --cwd selects where the resumed session runs, not where its file is found.
  const relativeCandidate = resolve(process.cwd(), normalizedId);
  const pathLike = normalizedId.includes("/") || normalizedId.includes("\\") || (
    normalizedId.endsWith(".jsonl") && existsSync(relativeCandidate)
  );
  if (pathLike) {
    const path = relativeCandidate;
    if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) {
      throw new Error(`Session '${normalizedId}' was not found. Use an existing session ID or file path.`);
    }
    const header = readSessionHeader(path);
    return { path, recordedCwd: header.cwd };
  }
  const candidates = existsSync(sessionsDir) ? readdirSync(sessionsDir).filter((name) => name.endsWith(".jsonl")) : [];
  const matches: Array<{ path: string; name: string; id: string; recordedCwd: string }> = [];
  for (const name of candidates) {
    const path = join(sessionsDir, name);
    try {
      const header = readSessionHeader(path);
      if (name === normalizedId || header.id === normalizedId || header.id.startsWith(normalizedId)) {
        matches.push({ path, name, id: header.id, recordedCwd: header.cwd });
      }
    } catch {
      // Ignore unrelated malformed files during global lookup.
    }
  }
  if (matches.length === 0) {
    throw new Error(
      `Session '${normalizedId}' was not found in ${sessionsDir}. ` +
      "Use a session ID, unique ID prefix, session file name, or .jsonl path.",
    );
  }
  const exactMatches = matches.filter((match) => match.id === normalizedId);
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length > 1) {
    throw new Error(`Session '${normalizedId}' is ambiguous: ${exactMatches.map((match) => `${match.id} (${match.recordedCwd})`).join(", ")}.`);
  }
  if (matches.length > 1) {
    throw new Error(`Session '${normalizedId}' is ambiguous: ${matches.map((match) => `${match.id} (${match.recordedCwd})`).join(", ")}.`);
  }
  return matches[0]!;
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
    sessionManager = SessionManager.open(opts.resumeSession, getSessionsDir(), cwd);
  } else if (opts.sessionId) {
    const resolved = await resolveSessionReference(opts.sessionId, cwd);
    const selectedCwd = opts.cwdOverride === true ? cwd : resolved.recordedCwd;
    if (opts.cwdOverride !== true && !existsSync(resolved.recordedCwd)) {
      throw new Error(`The recorded session folder '${resolved.recordedCwd}' no longer exists. Re-run with --cwd <path>.`);
    }
    if (!sameCwd(cwd, resolved.recordedCwd)) {
      process.stderr.write(opts.cwdOverride === true
        ? `Warning: session recorded folder '${resolved.recordedCwd}' differs from --cwd override '${cwd}'.\n`
        : `Warning: session recorded folder '${resolved.recordedCwd}' differs from current folder '${cwd}'; using the recorded folder.\n`);
    }
    sessionManager = SessionManager.open(resolved.path, getSessionsDir(), selectedCwd);
  } else {
    sessionManager = SessionManager.create(cwd, getSessionsDir());
  }
  const effectiveCwd = sessionManager.getCwd();

  const settingsManager = opts.ephemeral
    ? SettingsManager.inMemory({
        defaultThinkingLevel: opts.thinkingLevel || config.agent.thinkingLevel,
      })
    : SettingsManager.create(effectiveCwd, agentDir);

  // --- Auth & Model Registry ---
  // QDevBot supplies credentials from its own config. Do not let the embedded
  // Pi layer create or mutate a second auth file.
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: opts.ephemeral ? null : `${agentDir}/models.json`,
    refreshOnCreate: false,
  });
  const modelRegistry = new ModelRegistry(modelRuntime);

  await registerConfiguredProviders(modelRegistry, modelRuntime, config.models.providers);

  // --- Resolve model from config providers first (correct baseUrl + apiKey) ---
  const modelRef = opts.model || config.agent.defaultModel;
  const { provider, modelId } = parseModelRef(modelRef);
  const modelResolution = opts.modelResolution ?? "compatible";
  let model = resolveModelFromConfig(modelRegistry, config, provider, modelId, modelResolution);
  if (modelResolution === "exact" && !model) {
    throw new Error(`Exact model ${provider}/${modelId} is not configured and available; fallback is disabled for Desktop Sessions.`);
  }

  // The selected provider is in use at startup. Unconfigured built-ins retain
  // the compatibility fallback; configured providers must resolve their own
  // credential and may never receive another provider's key.
  if (model && !modelRuntime.hasConfiguredAuth(model.provider)) {
    const configured = config.models.providers[model.provider];
    if (configured) {
      const selectedKey = resolveProviderApiKey(model.provider, configured);
      if (!selectedKey) throw new Error(`Provider ${model.provider} has no configured credential.`);
      await modelRuntime.setRuntimeApiKey(model.provider, selectedKey);
    } else if (modelResolution !== "exact") {
      const firstKey = firstConfiguredProviderApiKey(config.models.providers);
      if (firstKey) await modelRuntime.setRuntimeApiKey(model.provider, firstKey);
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

  // --- API key resolver (shared by parent Agent and SubagentRunner) ---
  const configApiKeyResolver = async (_prov: string): Promise<string | undefined> => {
    // Exact provider name match
    const exact = config.models.providers[_prov];
    const exactKey = exact ? resolveProviderApiKey(_prov, exact) : undefined;
    if (exactKey) return exactKey;
    // Fallback: return first available API key from any configured provider
    return firstConfiguredProviderApiKey(config.models.providers);
  };

  // Pi checks auth before invoking Agent.getApiKey. Apply the strict provider
  // resolver there too, so an unavailable selected/subagent provider reports
  // its configuration error at request time rather than a generic SDK error.
  const checkAuth = modelRuntime.checkAuth.bind(modelRuntime);
  modelRuntime.checkAuth = async (requestedProvider, options) => {
    const configured = config.models.providers[requestedProvider];
    if (configured) {
      const key = resolveProviderApiKey(requestedProvider, configured);
      if (key) await modelRuntime.setRuntimeApiKey(requestedProvider, key);
    }
    return checkAuth(requestedProvider, options);
  };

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
      modelRuntime,
      getApiKey: configApiKeyResolver,
      cwd: effectiveCwd,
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
    : createBaseToolsOverride(effectiveCwd, toolsConfig, hooksConfig, bgConfig, opts.trace);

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
          effectiveCwd,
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
    cwd: effectiveCwd,
    agentDir,
    settingsManager,
    systemPrompt,
    // Project-local Pi extensions are executable code. QDevBot does not expose
    // Pi's extension approval UI, so they must never be auto-loaded.
    noExtensions: true,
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
    streamFn: (requestModel, context, options) => modelRuntime.streamSimple(requestModel, context, options),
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
    modelRuntime,
    initialActiveToolNames: activeToolNames,
    allowedToolNames: standalone ? activeToolNames : undefined,
    cwd: effectiveCwd,
  });

  // --- Disable SDK auto-compaction (we manage it ourselves) ---
  session.setAutoCompactionEnabled(false);

  if (opts.persistSessionImmediately) {
    persistSessionFileImmediately(sessionManager);
  }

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
    modelRegistry,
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
