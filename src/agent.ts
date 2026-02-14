/**
 * Pi-Agent SDK session wrapper for qdevBot.
 * Constructs Agent + AgentSession directly with our own tools, system prompt,
 * MCP manager, and event handling — bypassing Pi's createAgentSession().
 */

import { Agent } from "@mariozechner/pi-agent-core";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import {
  AgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  AuthStorage,
  ModelRegistry,
  convertToLlm,
} from "@mariozechner/pi-coding-agent";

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
  type QdevBotConfig,
  type CompactionConfig,
} from "./config.js";
import { buildQdevBotSystemPrompt, PromptMode } from "./prompts/index.js";
import { createBaseToolsOverride, createCustomTools } from "./tools/index.js";
import { InstrMCPAdapter } from "./mcp/instrmcp-adapter.js";
import { BackgroundTaskManager } from "./background/manager.js";
import { BackgroundSignal } from "./background/signal.js";
import { MemoryManager } from "./memory/index.js";
import { createAutoRecallTransform } from "./memory/auto-recall.js";
import { createToolResultPruner, buildCompactInstructions, extractStateFiles, createStateLoaderTransform } from "./compaction/index.js";
import { PlanManager } from "./planning/index.js";
import { resolve, dirname } from "path";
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
  /** Override thinking level */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  /** Run without persistent state (in-memory session) */
  ephemeral?: boolean;
  /** Prompt mode: Full (all sections) or Sub (no skills/memory/heartbeats) */
  promptMode?: PromptMode;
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
  /** Plan manager for plan mode. */
  planManager: PlanManager;
  /** Get current context window usage. Returns undefined if not available. */
  getContextUsage: () => ContextUsageInfo | undefined;
  /** Manually compact the session with physics-aware instructions. */
  compact: (userInstructions?: string) => Promise<void>;
  /** Dispose all resources (session, MCP adapter, background tasks). */
  dispose: () => Promise<void>;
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
  } else {
    sessionManager = SessionManager.create(cwd, getSessionsDir());
  }

  const settingsManager = opts.ephemeral
    ? SettingsManager.inMemory({
        defaultThinkingLevel: opts.thinkingLevel || config.agent.thinkingLevel,
      })
    : SettingsManager.create(cwd, agentDir);

  // --- Auth & Model Registry ---
  const authStorage = new AuthStorage(
    opts.ephemeral ? undefined : `${agentDir}/auth.json`
  );

  const modelRegistry = new ModelRegistry(
    authStorage,
    opts.ephemeral ? undefined : `${agentDir}/models.json`
  );

  for (const [providerName, providerConfig] of Object.entries(
    config.models.providers
  )) {
    modelRegistry.registerProvider(providerName, {
      baseUrl: providerConfig.baseUrl,
      apiKey: providerConfig.apiKey,
      api: providerConfig.api as "anthropic-messages",
      models: providerConfig.models,
    });
    if (providerConfig.apiKey) {
      authStorage.setRuntimeApiKey(providerName, providerConfig.apiKey);
    }
  }

  // --- Resolve model from config providers first (correct baseUrl + apiKey) ---
  const modelRef = opts.model || config.agent.defaultModel;
  const { provider, modelId } = parseModelRef(modelRef);
  let model = resolveModelFromConfig(modelRegistry, config, provider, modelId);

  // Ensure authStorage has the API key for the model's provider name
  if (model && !authStorage.hasAuth(model.provider)) {
    const firstKey = Object.values(config.models.providers).find(p => p.apiKey)?.apiKey;
    if (firstKey) {
      authStorage.setRuntimeApiKey(model.provider, firstKey);
    }
  }

  // --- InstrMCP Adapter (eager connection) ---
  let instrMCPAdapter: InstrMCPAdapter | null = null;
  const mcpConfig = config.mcp?.instrMCP;
  if (mcpConfig && (mcpConfig.url || mcpConfig.command)) {
    instrMCPAdapter = new InstrMCPAdapter(mcpConfig);
    try {
      await instrMCPAdapter.connect();
    } catch (err: any) {
      // Log warning but don't crash — degrade gracefully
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

  if (bgSettings.enabled) {
    bgManager = new BackgroundTaskManager();
    bgSignal = new BackgroundSignal();
    bgConfig = {
      manager: bgManager,
      signal: bgSignal,
      instrMcpTimeoutMs: bgSettings.instrMcpTimeoutMs,
      bashTimeoutMs: bgSettings.bashTimeoutMs,
      enabled: true,
    };
  }

  // --- Build our tools ---
  const memoryDir = `${workspaceDir}/memory`;
  const memoryManager = new MemoryManager(memoryDir);
  const planManager = new PlanManager(workspaceDir);

  const baseToolsOverride = createBaseToolsOverride(cwd, bgConfig, planManager);
  const customTools = createCustomTools(instrMCPAdapter, memoryManager, bgConfig, planManager);
  const activeToolNames = Object.keys(baseToolsOverride);

  // --- Build our system prompt ---

  const systemPrompt = buildQdevBotSystemPrompt({
    mode,
    workspaceDir,
    activeTools: activeToolNames,
    mcpToolNames: instrMCPAdapter?.getToolNames() ?? [],
    mcpAnnotations: instrMCPAdapter?.getAnnotations(),
    disabledTools: instrMCPAdapter ? new Set(instrMCPAdapter.getDisabledTools()) : undefined,
  });

  // --- Resource Loader (injects our prompt) ---
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    systemPrompt,
    noExtensions: opts.ephemeral,
    noSkills: true, // Skills loaded via workspace context
    noPromptTemplates: opts.ephemeral,
    noThemes: opts.ephemeral,
  });
  await resourceLoader.reload();

  // --- Core Agent (LLM loop engine) ---
  // Resolve API key directly from config.json — the only auth source.
  const configApiKeyResolver = async (_prov: string): Promise<string | undefined> => {
    // Exact provider name match
    const exact = config.models.providers[_prov];
    if (exact?.apiKey) return exact.apiKey;
    // Fallback: return first available API key from any configured provider
    for (const pc of Object.values(config.models.providers)) {
      if (pc.apiKey) return pc.apiKey;
    }
    return undefined;
  };

  const thinkingLevel = opts.thinkingLevel || config.agent.thinkingLevel;
  const autoRecallConfig = resolveAutoRecallConfig(config);

  // --- Compose transformContext: pruner → state loader → auto-recall ---
  const pruner = createToolResultPruner(compactionConfig.toolResultPruning);
  const stateLoader = createStateLoaderTransform(workspaceDir);
  const autoRecall = createAutoRecallTransform(memoryManager, autoRecallConfig);

  const transformContext = async (messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> => {
    // Phase 1: prune old large tool results
    const pruned = pruner(messages);
    // Phase 2: inject compaction state files
    const withState = stateLoader(pruned);
    // Phase 3: inject auto-recalled memories
    return autoRecall(withState, signal);
  };

  const agent = new Agent({
    initialState: {
      model: model || undefined,
      thinkingLevel,
    },
    convertToLlm,
    getApiKey: configApiKeyResolver,
    transformContext,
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
    cwd,
  });

  // --- Disable SDK auto-compaction (we manage it ourselves) ---
  session.setAutoCompactionEnabled(false);

  // --- Context usage helper ---
  function getContextUsage(): ContextUsageInfo | undefined {
    const usage = session.getContextUsage();
    if (!usage) return undefined;
    return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
  }

  // --- Manual compact helper ---
  async function compactSession(userInstructions?: string): Promise<void> {
    const instructions = buildCompactInstructions(workspaceDir, compactionConfig, userInstructions);
    const result = await session.compact(instructions);
    // Extract structured state files from the compaction summary
    if (result?.summary) {
      extractStateFiles(result.summary, workspaceDir);
    }
  }

  // --- Dispose function ---
  async function dispose(): Promise<void> {
    session.dispose();
    if (bgManager) bgManager.dispose();
    if (bgSignal) bgSignal.dispose();
    if (instrMCPAdapter) {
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
    planManager,
    getContextUsage,
    compact: compactSession,
    dispose,
  };
}

/**
 * Resolve a model from config providers first, then fall back to built-in.
 * Config providers have the correct baseUrl and apiKey, so they must be preferred.
 *
 * Resolution order:
 * 1. Exact match in config provider (provider + modelId)
 * 2. modelId in any config provider (handles provider name mismatch)
 * 3. Prefix match in any config provider (e.g., "claude-sonnet-4-5" ↔ "claude-sonnet-4-5-20250929")
 * 4. First model from first config provider (final fallback)
 * 5. Built-in model from registry (last resort)
 */
function resolveModelFromConfig(
  registry: ModelRegistry,
  config: QdevBotConfig,
  provider: string,
  modelId: string
): ReturnType<ModelRegistry["find"]> {
  // 1. Exact match in config provider
  const configProvider = config.models.providers[provider];
  if (configProvider) {
    const m = registry.find(provider, modelId);
    if (m) return m;
  }

  // 2. Try modelId in each config provider
  for (const providerName of Object.keys(config.models.providers)) {
    const m = registry.find(providerName, modelId);
    if (m) return m;
  }

  // 3. Prefix match in config providers
  for (const [providerName, providerConfig] of Object.entries(config.models.providers)) {
    for (const cm of providerConfig.models) {
      if (modelId.startsWith(cm.id) || cm.id.startsWith(modelId)) {
        const m = registry.find(providerName, cm.id);
        if (m) return m;
      }
    }
  }

  // 4. First model from first config provider
  for (const [providerName, providerConfig] of Object.entries(config.models.providers)) {
    if (providerConfig.models.length > 0) {
      const m = registry.find(providerName, providerConfig.models[0].id);
      if (m) return m;
    }
  }

  // 5. Built-in model (last resort)
  return registry.find(provider, modelId);
}

/**
 * Get path to the default workspace template bundled with the package.
 */
function getDefaultWorkspaceTemplate(): string {
  const __dirname_resolved = dirname(fileURLToPath(import.meta.url));
  return resolve(__dirname_resolved, "..", "workspace");
}

export { AgentSession, SessionManager };
