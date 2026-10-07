/**
 * Config loading and user state directory management.
 * Handles ~/.qdevbot/ directory creation and config file loading.
 *
 * Config is stored in ~/.qdevbot/config/ as 4 focused files:
 *   model.json     — defaultModel, thinkingLevel, providers
 *   instrmcp.json  — instrMCP connection, paramFilter, disabledTools
 *   mcp.json       — generic MCP servers
 *   setting.json   — memory, background, compaction
 *
 * Auto-migrates from legacy single config.json on first load.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, rmSync, unlinkSync, readdirSync, lstatSync, chmodSync } from "fs";
import { join, resolve, relative, sep as pathSep } from "path";
import { qdevbotHome } from "./qdevbot-home.js";
import {
  type CompactionConfig,
  type ToolResultPruningConfig,
  resolveCompactionConfig,
} from "./compaction/index.js";
import type { SubagentConfig, SubagentRole, RoleConfig } from "./subagent/types.js";
import type { HooksConfig } from "./hooks/index.js";

export interface AutoRecallConfig {
  enabled: boolean;
  limit: number;
}

export interface BackgroundConfig {
  enabled: boolean;
  instrMcpTimeoutMs: number;
  bashTimeoutMs: number;
  delegateTimeoutMs: number;
}

export type Profile = "measurement" | "coding";

// --- Loop / Goal / Recap config (Spec 1 + Spec 2) ---

/** Loop mode (ContinuationDriver) tuning. */
export interface LoopConfig {
  /** Default iteration cap for bare `/loop` when N is omitted. */
  maxIterationsDefault: number;
  /** Absolute whole-run safety ceiling (defense-in-depth across both modes). */
  hardCap: number;
}

/** Per-goal budget limits. All optional — an unset axis is unbounded. */
export interface GoalBudgetLimits {
  tokenBudget?: number;
  turnBudget?: number;
  wallClockBudgetMs?: number;
}

/** Bounds on how many goals the model may enqueue / the queue may hold. */
export interface GoalQueueSpawnCap {
  maxEnqueuesPerRun: number;
  maxQueueLength: number;
}

/** Goal mode config: default budget applied at promotion + queue spawn caps. */
export interface GoalConfig {
  defaultBudget: GoalBudgetLimits;
  queue: { spawnCap: GoalQueueSpawnCap };
}

/** User-override shape for `goal` (deep-partial of GoalConfig). */
export interface GoalConfigOverride {
  defaultBudget?: Partial<GoalBudgetLimits>;
  queue?: { spawnCap?: Partial<GoalQueueSpawnCap> };
}

/** Recap (self-orientation) config. */
export interface RecapConfig {
  /** On by default in goal mode; opt-in for bare loop mode. */
  enabled: boolean;
  /** Hard cap on the captured `lastRecap` length. */
  maxChars: number;
}

export interface ToolsConfig {
  bash: {
    /** Optional bash-compatible shell executable, primarily for Windows. */
    shellPath?: string;
  };
  read: {
    maxFileBytes: number;
    maxLines: number;
    maxLineChars: number;
  };
  search: {
    spawnTimeoutMs: number;
    defaultHeadLimit: number;
  };
  findFiles: {
    defaultHeadLimit: number;
  };
  patch: {
    validation: {
      enabled: boolean;
      hooks: Record<string, string>;
      timeoutMs: number;
    };
  };
}

export interface QdevBotConfig {
  models: {
    providers: Record<string, ProviderConfig>;
  };
  agent: {
    defaultModel: string;
    workspace: string;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  };
  mcp: Record<string, MCPServerConfig>;
  memory?: {
    autoRecall?: Partial<AutoRecallConfig>;
  };
  background?: Partial<BackgroundConfig>;
  compaction?: Partial<CompactionConfig> & { toolResultPruning?: Partial<ToolResultPruningConfig> };
  subagent?: Partial<SubagentConfig>;
  tools?: Partial<ToolsConfig>;
  profile?: Profile;
  hooks?: Partial<HooksConfig>;
  loop?: Partial<LoopConfig>;
  goal?: GoalConfigOverride;
  recap?: Partial<RecapConfig>;
  paramFilter?: {
    enabled?: boolean;
    drivers?: Record<string, { hidden: string[] }>;
  };
  disabledTools?: string[];
}

export type { CompactionConfig, ToolResultPruningConfig };

export interface ProviderConfig {
  baseUrl: string;
  apiKey?: string;
  /** Name of an environment variable; resolved at use, never saved as a key. */
  apiKeyEnv?: string;
  api: string;
  /**
   * Optional custom HTTP headers sent with every request to this provider.
   * Overrides qdevBot's default User-Agent — useful to bypass Cloudflare bot
   * rules that block the OpenAI/Anthropic SDK User-Agents (see model-resolver.ts).
   */
  headers?: Record<string, string>;
  models: Array<{
    id: string;
    name: string;
    reasoning: boolean;
    input: ("text" | "image")[];
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    contextWindow: number;
    maxTokens: number;
  }>;
}

export function resolveProviderApiKey(
  providerName: string,
  config: Pick<ProviderConfig, "apiKey" | "apiKeyEnv">,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (config.apiKeyEnv !== undefined && config.apiKey !== undefined) {
    throw new Error(`Provider ${providerName} must configure apiKeyEnv or apiKey, not both.`);
  }
  if (config.apiKeyEnv !== undefined) {
    if (typeof config.apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(config.apiKeyEnv)) {
      throw new Error(`Provider ${providerName} has an invalid apiKeyEnv name; allowed pattern: ^[A-Z_][A-Z0-9_]{0,127}$.`);
    }
    const value = environment[config.apiKeyEnv];
    if (!value) throw new Error(`Provider ${providerName} requires environment variable ${config.apiKeyEnv}.`);
    return value;
  }
  return config.apiKey || undefined;
}

export interface MCPServerConfig {
  // HTTP mode (Streamable HTTP)
  url?: string;
  headers?: Record<string, string>;
  // STDIO mode
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

// --- Split config interfaces ---

export interface ModelConfig {
  defaultModel: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  providers: Record<string, ProviderConfig>;
}

export interface InstrMCPConfig {
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  paramFilter?: {
    enabled?: boolean;
    drivers?: Record<string, { hidden: string[] }>;
  };
  disabledTools?: string[];
}

export interface GenericMCPConfig {
  [serverName: string]: MCPServerConfig;
}

export interface SettingConfig {
  memory?: {
    autoRecall?: Partial<AutoRecallConfig>;
  };
  background?: Partial<BackgroundConfig>;
  compaction?: Partial<CompactionConfig> & { toolResultPruning?: Partial<ToolResultPruningConfig> };
  subagent?: Partial<SubagentConfig>;
  tools?: Partial<ToolsConfig>;
  profile?: Profile;
  hooks?: Partial<HooksConfig>;
  loop?: Partial<LoopConfig>;
  goal?: GoalConfigOverride;
  recap?: Partial<RecapConfig>;
}

// --- Path constants ---

const QDEVBOT_DIR = qdevbotHome();
const LEGACY_CONFIG_PATH = join(QDEVBOT_DIR, "config.json");
const CONFIG_DIR = join(QDEVBOT_DIR, "config");
const MODEL_CONFIG_PATH = join(CONFIG_DIR, "model.json");
const INSTRMCP_CONFIG_PATH = join(CONFIG_DIR, "instrmcp.json");
const MCP_CONFIG_PATH = join(CONFIG_DIR, "mcp.json");
const SETTING_CONFIG_PATH = join(CONFIG_DIR, "setting.json");
const HISTORY_PATH = join(QDEVBOT_DIR, "history.json");
const SESSIONS_DIR = join(QDEVBOT_DIR, "sessions");
const GOALS_DIR = join(QDEVBOT_DIR, "goals");
const WORKSPACE_DIR = join(QDEVBOT_DIR, "workspace");
const MEMORY_DIR = join(WORKSPACE_DIR, "memory");
const LOGS_DIR = join(QDEVBOT_DIR, "logs");

// --- Path getters ---

export function getQdevBotDir(): string {
  return QDEVBOT_DIR;
}

export function getConfigDir(): string {
  return CONFIG_DIR;
}

/** @deprecated Use getConfigDir() — kept for backward compatibility. */
export function getConfigPath(): string {
  return LEGACY_CONFIG_PATH;
}

export function getHistoryPath(): string {
  return HISTORY_PATH;
}

export function getSessionsDir(): string {
  return SESSIONS_DIR;
}

/** Directory holding per-session goal sidecar JSON (Spec 2). */
export function getGoalsDir(): string {
  return GOALS_DIR;
}

export function getWorkspaceDir(): string {
  return WORKSPACE_DIR;
}

export function getLogsDir(): string {
  return LOGS_DIR;
}

export function getMemoryDir(): string {
  return MEMORY_DIR;
}

// --- JSON file helpers ---

function loadJsonFile<T>(path: string, fallback: T): T {
  if (existsSync(path)) {
    try {
      return JSON.parse(readFileSync(path, "utf-8")) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function saveJsonFile(path: string, data: unknown): void {
  ensureDir(CONFIG_DIR);
  chmodSync(CONFIG_DIR, 0o700);
  writeFileSync(path, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  chmodSync(path, 0o600);
}

// --- Individual config load/save ---

export function loadModelConfig(): ModelConfig {
  return loadJsonFile<ModelConfig>(MODEL_CONFIG_PATH, getDefaultModelConfig());
}

export function saveModelConfig(config: ModelConfig): void {
  saveJsonFile(MODEL_CONFIG_PATH, config);
}

export function loadInstrMCPConfig(): InstrMCPConfig {
  return loadJsonFile<InstrMCPConfig>(INSTRMCP_CONFIG_PATH, {});
}

export function saveInstrMCPConfig(config: InstrMCPConfig): void {
  saveJsonFile(INSTRMCP_CONFIG_PATH, config);
}

export function loadGenericMCPConfig(): GenericMCPConfig {
  return loadJsonFile<GenericMCPConfig>(MCP_CONFIG_PATH, {});
}

export function saveGenericMCPConfig(config: GenericMCPConfig): void {
  saveJsonFile(MCP_CONFIG_PATH, config);
}

export function loadSettingConfig(): SettingConfig {
  return loadJsonFile<SettingConfig>(SETTING_CONFIG_PATH, {});
}

export function saveSettingConfig(config: SettingConfig): void {
  saveJsonFile(SETTING_CONFIG_PATH, config);
}

// --- Split / Compose ---

/**
 * Split a composite QdevBotConfig into 4 focused config objects.
 * Pure function — no filesystem access.
 */
export function splitOldConfig(old: QdevBotConfig): {
  model: ModelConfig;
  instrMcp: InstrMCPConfig;
  genericMcp: GenericMCPConfig;
  setting: SettingConfig;
} {
  const { instrMCP, ...otherMcp } = old.mcp || {};

  const instrMcp: InstrMCPConfig = { ...(instrMCP || {}) };
  if (old.paramFilter) instrMcp.paramFilter = old.paramFilter;
  if (old.disabledTools && old.disabledTools.length > 0) instrMcp.disabledTools = old.disabledTools;

  const setting: SettingConfig = {};
  if (old.memory) setting.memory = old.memory;
  if (old.background) setting.background = old.background;
  if (old.compaction) setting.compaction = old.compaction;
  if (old.subagent) setting.subagent = old.subagent;
  if (old.tools) setting.tools = old.tools;
  if (old.profile) setting.profile = old.profile;
  if (old.hooks) setting.hooks = old.hooks;
  if (old.loop) setting.loop = old.loop;
  if (old.goal) setting.goal = old.goal;
  if (old.recap) setting.recap = old.recap;

  return {
    model: {
      defaultModel: old.agent.defaultModel,
      thinkingLevel: old.agent.thinkingLevel,
      providers: old.models.providers,
    },
    instrMcp,
    genericMcp: otherMcp,
    setting,
  };
}

/**
 * Compose 4 focused config objects back into a composite QdevBotConfig.
 * Pure function — no filesystem access.
 */
export function composeConfig(
  model: ModelConfig,
  instrMcp: InstrMCPConfig,
  genericMcp: GenericMCPConfig,
  setting: SettingConfig,
): QdevBotConfig {
  const { paramFilter, disabledTools, ...instrMcpConnection } = instrMcp;

  const mcp: Record<string, MCPServerConfig> = { ...genericMcp };
  if (Object.keys(instrMcpConnection).length > 0) {
    mcp.instrMCP = instrMcpConnection;
  }

  const config: QdevBotConfig = {
    models: { providers: model.providers },
    agent: {
      defaultModel: model.defaultModel,
      workspace: WORKSPACE_DIR,
      thinkingLevel: model.thinkingLevel,
    },
    mcp,
  };

  if (paramFilter) config.paramFilter = paramFilter;
  if (disabledTools && disabledTools.length > 0) config.disabledTools = disabledTools;
  if (setting.memory) config.memory = setting.memory;
  if (setting.background) config.background = setting.background;
  if (setting.compaction) config.compaction = setting.compaction;
  if (setting.subagent) config.subagent = setting.subagent;
  if (setting.tools) config.tools = setting.tools;
  if (setting.profile) config.profile = setting.profile;
  if (setting.hooks) config.hooks = setting.hooks;
  if (setting.loop) config.loop = setting.loop;
  if (setting.goal) config.goal = setting.goal;
  if (setting.recap) config.recap = setting.recap;

  return config;
}

// --- Migration ---

/**
 * Auto-migrate legacy config.json → config/ directory.
 * Only runs if old file exists and config/ dir doesn't.
 */
export function migrateConfigIfNeeded(): void {
  if (existsSync(LEGACY_CONFIG_PATH) && !existsSync(CONFIG_DIR)) {
    const raw = readFileSync(LEGACY_CONFIG_PATH, "utf-8");
    const old = JSON.parse(raw) as QdevBotConfig;
    const { model, instrMcp, genericMcp, setting } = splitOldConfig(old);

    ensureDir(CONFIG_DIR);
    saveJsonFile(MODEL_CONFIG_PATH, model);
    saveJsonFile(INSTRMCP_CONFIG_PATH, instrMcp);
    saveJsonFile(MCP_CONFIG_PATH, genericMcp);
    saveJsonFile(SETTING_CONFIG_PATH, setting);
    unlinkSync(LEGACY_CONFIG_PATH);
  }
}

// --- Composite config load/save ---

/**
 * Load config from ~/.qdevbot/config/ (4 files) or legacy config.json.
 * Auto-migrates legacy format on first load.
 * Returns default config if nothing exists.
 */
export function loadConfig(): QdevBotConfig {
  migrateConfigIfNeeded();

  if (existsSync(CONFIG_DIR)) {
    return composeConfig(
      loadModelConfig(),
      loadInstrMCPConfig(),
      loadGenericMCPConfig(),
      loadSettingConfig(),
    );
  }

  // Fallback: legacy config.json (shouldn't happen post-migration)
  if (existsSync(LEGACY_CONFIG_PATH)) {
    return JSON.parse(readFileSync(LEGACY_CONFIG_PATH, "utf-8")) as QdevBotConfig;
  }

  return getDefaultConfig();
}

/**
 * Save config to ~/.qdevbot/config/ (4 files).
 * Splits composite config and writes individual files.
 */
export function saveConfig(config: QdevBotConfig): void {
  const { model, instrMcp, genericMcp, setting } = splitOldConfig(config);
  ensureDir(CONFIG_DIR);
  saveJsonFile(MODEL_CONFIG_PATH, model);
  saveJsonFile(INSTRMCP_CONFIG_PATH, instrMcp);
  saveJsonFile(MCP_CONFIG_PATH, genericMcp);
  saveJsonFile(SETTING_CONFIG_PATH, setting);
}

/**
 * Default paths (relative to targetDir, forward-slash, no leading slash) that
 * `syncWorkspaceFromTemplate` must never delete even when absent from the
 * template — they hold user-owned state populated at runtime.
 */
export const DEFAULT_WORKSPACE_PRESERVE_PATHS: readonly string[] = [
  "memory",
  "plans",
  "index.sqlite",
  "index.sqlite-wal",
  "index.sqlite-shm",
  "index.sqlite-journal",
  "compaction/safety.md",
  "compaction/device-state.md",
  "compaction/data-file.md",
];

/**
 * Mirror-sync templateDir → targetDir:
 *   1. Index every file/dir the template ships (relative, forward-slash paths).
 *   2. Walk targetDir post-order; remove any entry absent from the template
 *      unless its relative path matches a `preservePaths` entry (exact-equal
 *      or `startsWith(preserve + "/")`) or it has a preserved descendant
 *      (e.g. don't delete `compaction/` if `compaction/safety.md` is preserved).
 *   3. Copy the template into targetDir, but skip overwriting any preserved
 *      path that already exists in the target (so user-edited files like
 *      `memory/knowledge.md` survive even though the template ships a sample).
 *
 * Throws if `templateDir` is missing or not a directory — we refuse to prune
 * the workspace against a broken template, which would otherwise delete every
 * non-preserved file before failing. Refuses to operate on a symlinked
 * `targetDir` for the same reason.
 */
export function syncWorkspaceFromTemplate(
  templateDir: string,
  targetDir: string,
  preservePaths: readonly string[] = DEFAULT_WORKSPACE_PRESERVE_PATHS,
): void {
  if (!existsSync(templateDir) || !lstatSync(templateDir).isDirectory()) {
    throw new Error(`syncWorkspaceFromTemplate: templateDir not found or not a directory: ${templateDir}`);
  }
  // lstat (not exists) so a dangling targetDir symlink is detected too.
  const targetStat = lstatSync(targetDir, { throwIfNoEntry: false });
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`syncWorkspaceFromTemplate: targetDir is a symlink, refusing to sync: ${targetDir}`);
  }

  const templatePaths = collectRelativePaths(templateDir);

  const preserve = preservePaths
    .map((p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  const isPreserved = (rel: string): boolean =>
    preserve.some((p) => rel === p || rel.startsWith(`${p}/`));
  const hasPreservedDescendant = (rel: string): boolean =>
    preserve.some((p) => p.startsWith(`${rel}/`));

  if (existsSync(targetDir)) {
    pruneStaleEntries(targetDir, "", templatePaths, isPreserved, hasPreservedDescendant);
  }

  mkdirSync(targetDir, { recursive: true });
  cpSync(templateDir, targetDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(templateDir, src).split(pathSep).join("/");
      if (!rel) return true;
      // Don't write THROUGH a preserved symlink. If a user has e.g.
      // `target/memory -> /external/memory/`, the prune phase intentionally
      // leaves the symlink alone (preserved), but cpSync would otherwise
      // follow it and mutate files AND create subdirs outside the workspace.
      // This check runs before the isDirectory early-return so it applies to
      // both file and directory entries under the symlinked ancestor.
      for (const p of preserve) {
        if (rel === p || rel.startsWith(`${p}/`)) {
          const ancestor = join(targetDir, p);
          if (lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
        }
      }
      // Always recurse into directories — returning false on a dir would make
      // cpSync skip the entire subtree, so template-shipped seed files inside
      // a preserved dir (e.g. memory/.gitkeep) would never be installed.
      if (lstatSync(src).isDirectory()) return true;
      // Files: skip overwrite if preserved AND user already has it.
      if (isPreserved(rel) && existsSync(join(targetDir, rel))) return false;
      return true;
    },
  });
}

function collectRelativePaths(root: string): Set<string> {
  const paths = new Set<string>();
  if (!existsSync(root)) return paths;
  const walk = (absDir: string, relDir: string): void => {
    for (const name of readdirSync(absDir)) {
      const abs = join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      paths.add(rel);
      if (lstatSync(abs).isDirectory()) walk(abs, rel);
    }
  };
  walk(root, "");
  return paths;
}

function pruneStaleEntries(
  absDir: string,
  relDir: string,
  templatePaths: Set<string>,
  isPreserved: (rel: string) => boolean,
  hasPreservedDescendant: (rel: string) => boolean,
): void {
  for (const name of readdirSync(absDir)) {
    const abs = join(absDir, name);
    const rel = relDir ? `${relDir}/${name}` : name;
    if (isPreserved(rel)) continue;
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      // Template never ships symlinks. Any non-preserved symlink in the target
      // is stale — including one at a template-managed path (e.g. `skills` as
      // a symlink), where keeping it would let cpSync write through it to
      // somewhere outside the workspace. Unlink (don't follow).
      unlinkSync(abs);
      continue;
    }
    if (stat.isDirectory()) {
      pruneStaleEntries(abs, rel, templatePaths, isPreserved, hasPreservedDescendant);
      if (!templatePaths.has(rel) && !hasPreservedDescendant(rel)) {
        rmSync(abs, { recursive: true, force: true });
      }
    } else if (!templatePaths.has(rel)) {
      unlinkSync(abs);
    }
  }
}

/**
 * Initialize the ~/.qdevbot/ directory structure.
 * Copies workspace template from the package's workspace/ directory.
 * Always preserves existing config (migrates if needed).
 */
export function initializeUserDir(templateDir: string): void {
  // Migrate legacy config.json → config/ if needed
  migrateConfigIfNeeded();

  // Back up existing config from config/ dir
  let savedModel: ModelConfig | null = null;
  let savedInstrMcp: InstrMCPConfig | null = null;
  let savedGenericMcp: GenericMCPConfig | null = null;
  let savedSetting: SettingConfig | null = null;

  if (existsSync(CONFIG_DIR)) {
    savedModel = loadModelConfig();
    savedInstrMcp = loadInstrMCPConfig();
    savedGenericMcp = loadGenericMCPConfig();
    savedSetting = loadSettingConfig();
  }

  ensureDir(QDEVBOT_DIR);
  ensureDir(SESSIONS_DIR);
  ensureDir(LOGS_DIR);

  // Always refresh workspace from template, removing stale items.
  syncWorkspaceFromTemplate(templateDir, WORKSPACE_DIR);

  // Ensure memory subdirectories exist (template may only have .gitkeep)
  ensureDir(MEMORY_DIR);
  ensureDir(join(MEMORY_DIR, "log"));

  // Restore backed-up config or write defaults
  ensureDir(CONFIG_DIR);
  if (savedModel) {
    saveJsonFile(MODEL_CONFIG_PATH, savedModel);
    saveJsonFile(INSTRMCP_CONFIG_PATH, savedInstrMcp || {});
    saveJsonFile(MCP_CONFIG_PATH, savedGenericMcp || {});
    saveJsonFile(SETTING_CONFIG_PATH, savedSetting || {});
  } else {
    const defaults = splitOldConfig(getDefaultConfig());
    saveJsonFile(MODEL_CONFIG_PATH, defaults.model);
    saveJsonFile(INSTRMCP_CONFIG_PATH, defaults.instrMcp);
    saveJsonFile(MCP_CONFIG_PATH, defaults.genericMcp);
    saveJsonFile(SETTING_CONFIG_PATH, defaults.setting);
  }
}

/**
 * Remove the entire ~/.qdevbot/ directory and all its contents.
 */
export function removeUserDir(): void {
  rmSync(QDEVBOT_DIR, { recursive: true, force: true });
}

/**
 * Check if ~/.qdevbot/ has been initialized.
 * Accepts either config/ directory or legacy config.json.
 */
export function isInitialized(): boolean {
  return existsSync(QDEVBOT_DIR) && (existsSync(CONFIG_DIR) || existsSync(LEGACY_CONFIG_PATH)) && existsSync(WORKSPACE_DIR);
}

/**
 * Parse provider/model from "provider/modelId" format.
 */
export function parseModelRef(ref: string): { provider: string; modelId: string } {
  const slashIdx = ref.indexOf("/");
  if (slashIdx === -1) {
    return { provider: "anthropic", modelId: ref };
  }
  return {
    provider: ref.slice(0, slashIdx),
    modelId: ref.slice(slashIdx + 1),
  };
}

function getDefaultConfig(): QdevBotConfig {
  return {
    models: {
      providers: {},
    },
    agent: {
      defaultModel: "anthropic/claude-sonnet-4-5",
      workspace: WORKSPACE_DIR,
      thinkingLevel: "high",
    },
    mcp: {},
  };
}

function getDefaultModelConfig(): ModelConfig {
  return {
    defaultModel: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "high",
    providers: {},
  };
}

const DEFAULT_AUTO_RECALL: AutoRecallConfig = {
  enabled: true,
  limit: 3,
};

const DEFAULT_BACKGROUND: BackgroundConfig = {
  enabled: true,
  instrMcpTimeoutMs: 60_000,
  bashTimeoutMs: 120_000,
  delegateTimeoutMs: 60_000,
};

const DEFAULT_TOOLS: ToolsConfig = {
  bash: {},
  read: {
    maxFileBytes: 10 * 1024 * 1024,
    maxLines: 2000,
    maxLineChars: 500,
  },
  search: {
    spawnTimeoutMs: 30_000,
    defaultHeadLimit: 50,
  },
  findFiles: {
    defaultHeadLimit: 200,
  },
  patch: {
    validation: {
      enabled: true,
      hooks: {
        // Use `npx` so we resolve the locally-installed tsc/typescript and
        // don't depend on a global install. tsc silently ignores positional
        // file args when tsconfig.json exists, so we validate the whole
        // project — slower but actually catches errors.
        ".ts": "npx tsc --noEmit",
        ".tsx": "npx tsc --noEmit",
        ".py": "python -m py_compile {file}",
      },
      timeoutMs: 15_000,
    },
  },
};

/**
 * Resolve tools config with defaults. Honors the profile-driven default flip
 * for tools.patch.validation.enabled:
 *   - profile === "measurement"  → defaults to false (lab-control: don't block)
 *   - profile === "coding"        → defaults to true  (run validation)
 *   - profile undefined           → defaults to true  (legacy compatibility)
 *
 * User-set values always win.
 */
export function resolveToolsConfig(config: QdevBotConfig): ToolsConfig {
  const profileDefault =
    config.profile === "measurement" ? false : true;
  const userValidationEnabled = config.tools?.patch?.validation?.enabled;
  const validationEnabled =
    typeof userValidationEnabled === "boolean" ? userValidationEnabled : profileDefault;

  return {
    bash: { ...DEFAULT_TOOLS.bash, ...config.tools?.bash },
    read: { ...DEFAULT_TOOLS.read, ...config.tools?.read },
    search: { ...DEFAULT_TOOLS.search, ...config.tools?.search },
    findFiles: { ...DEFAULT_TOOLS.findFiles, ...config.tools?.findFiles },
    patch: {
      validation: {
        ...DEFAULT_TOOLS.patch.validation,
        ...config.tools?.patch?.validation,
        enabled: validationEnabled,
        hooks: {
          ...DEFAULT_TOOLS.patch.validation.hooks,
          ...config.tools?.patch?.validation?.hooks,
        },
      },
    },
  };
}

/**
 * Resolve auto-recall config with defaults.
 */
export function resolveAutoRecallConfig(config: QdevBotConfig): AutoRecallConfig {
  return {
    ...DEFAULT_AUTO_RECALL,
    ...config.memory?.autoRecall,
  };
}

/**
 * Resolve background execution config with defaults.
 */
export function resolveBackgroundConfig(config: QdevBotConfig): BackgroundConfig {
  return {
    ...DEFAULT_BACKGROUND,
    ...config.background,
  };
}

/**
 * Resolve compaction config with defaults.
 */
export { resolveCompactionConfig };

const DEFAULT_SUBAGENT: SubagentConfig = {
  enabled: true,
  logDir: join(qdevbotHome(), "subagent-logs"),
  maxLogFiles: 100,
  roles: {},
};

// --- Loop / Goal / Recap defaults + resolvers ---

const DEFAULT_LOOP: LoopConfig = {
  maxIterationsDefault: 10,
  hardCap: 50,
};

const DEFAULT_GOAL: GoalConfig = {
  defaultBudget: {
    turnBudget: 25,
    tokenBudget: 500_000,
    wallClockBudgetMs: 30 * 60 * 1000, // 30 min
  },
  queue: {
    spawnCap: {
      maxEnqueuesPerRun: 3,
      maxQueueLength: 10,
    },
  },
};

const DEFAULT_RECAP: RecapConfig = {
  enabled: true,
  maxChars: 1500,
};

/** Resolve loop-mode config with defaults. */
export function resolveLoopConfig(config: QdevBotConfig): LoopConfig {
  return { ...DEFAULT_LOOP, ...config.loop };
}

/** Resolve goal-mode config with defaults (nested merge preserves siblings). */
export function resolveGoalConfig(config: QdevBotConfig): GoalConfig {
  return {
    defaultBudget: { ...DEFAULT_GOAL.defaultBudget, ...config.goal?.defaultBudget },
    queue: {
      spawnCap: { ...DEFAULT_GOAL.queue.spawnCap, ...config.goal?.queue?.spawnCap },
    },
  };
}

/** Resolve recap config with defaults. */
export function resolveRecapConfig(config: QdevBotConfig): RecapConfig {
  return { ...DEFAULT_RECAP, ...config.recap };
}

/**
 * Resolve subagent config with defaults.
 */
export function resolveSubagentConfig(config: QdevBotConfig): SubagentConfig {
  return {
    ...DEFAULT_SUBAGENT,
    ...config.subagent,
    roles: {
      ...DEFAULT_SUBAGENT.roles,
      ...config.subagent?.roles,
    },
  };
}

export type { SubagentConfig, SubagentRole, RoleConfig };
export type { HooksConfig, DoomLoopConfig, ReflectionConfig } from "./hooks/index.js";
export { DEFAULT_HOOKS, resolveHooksConfig } from "./hooks/index.js";

function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}
