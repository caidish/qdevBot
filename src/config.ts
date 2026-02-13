/**
 * Config loading and user state directory management.
 * Handles ~/.qdevbot/ directory creation and config file loading.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, rmSync } from "fs";
import { join, resolve } from "path";
import { homedir } from "os";
import {
  type CompactionConfig,
  type ToolResultPruningConfig,
  resolveCompactionConfig,
} from "./compaction/index.js";

export interface AutoRecallConfig {
  enabled: boolean;
  limit: number;
}

export interface BackgroundConfig {
  enabled: boolean;
  instrMcpTimeoutMs: number;
  bashTimeoutMs: number;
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
  paramFilter?: {
    enabled?: boolean;
    drivers?: Record<string, { hidden: string[] }>;
  };
  disabledTools?: string[];
}

export type { CompactionConfig, ToolResultPruningConfig };

export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  api: string;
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

export interface MCPServerConfig {
  // HTTP mode (Streamable HTTP)
  url?: string;
  headers?: Record<string, string>;
  // STDIO mode
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

const QDEVBOT_DIR = join(homedir(), ".qdevbot");
const CONFIG_PATH = join(QDEVBOT_DIR, "config.json");
const HISTORY_PATH = join(QDEVBOT_DIR, "history.json");
const SESSIONS_DIR = join(QDEVBOT_DIR, "sessions");
const WORKSPACE_DIR = join(QDEVBOT_DIR, "workspace");
const MEMORY_DIR = join(WORKSPACE_DIR, "memory");
const LOGS_DIR = join(QDEVBOT_DIR, "logs");

export function getQdevBotDir(): string {
  return QDEVBOT_DIR;
}

export function getConfigPath(): string {
  return CONFIG_PATH;
}

export function getHistoryPath(): string {
  return HISTORY_PATH;
}

export function getSessionsDir(): string {
  return SESSIONS_DIR;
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

/**
 * Load config from ~/.qdevbot/config.json.
 * Returns default config if file doesn't exist.
 */
export function loadConfig(): QdevBotConfig {
  if (existsSync(CONFIG_PATH)) {
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    return JSON.parse(raw) as QdevBotConfig;
  }
  return getDefaultConfig();
}

/**
 * Save config to ~/.qdevbot/config.json.
 */
export function saveConfig(config: QdevBotConfig): void {
  ensureDir(QDEVBOT_DIR);
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
}

/**
 * Initialize the ~/.qdevbot/ directory structure.
 * Copies workspace template from the package's workspace/ directory.
 * Always preserves config.json if it already exists.
 */
export function initializeUserDir(templateDir: string): void {
  // Back up config.json before touching anything
  let savedConfig: QdevBotConfig | null = null;
  if (existsSync(CONFIG_PATH)) {
    savedConfig = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  }

  ensureDir(QDEVBOT_DIR);
  ensureDir(SESSIONS_DIR);
  ensureDir(LOGS_DIR);

  // Always refresh workspace from template (overwrite stale files)
  cpSync(templateDir, WORKSPACE_DIR, { recursive: true });

  // Ensure memory subdirectories exist (template may only have .gitkeep)
  ensureDir(MEMORY_DIR);
  ensureDir(join(MEMORY_DIR, "log"));

  // Restore backed-up config or write defaults
  if (savedConfig) {
    writeFileSync(CONFIG_PATH, JSON.stringify(savedConfig, null, 2), "utf-8");
  } else {
    saveConfig(getDefaultConfig());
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
 */
export function isInitialized(): boolean {
  return existsSync(QDEVBOT_DIR) && existsSync(CONFIG_PATH) && existsSync(WORKSPACE_DIR);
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

const DEFAULT_AUTO_RECALL: AutoRecallConfig = {
  enabled: true,
  limit: 3,
};

const DEFAULT_BACKGROUND: BackgroundConfig = {
  enabled: true,
  instrMcpTimeoutMs: 60_000,
  bashTimeoutMs: 120_000,
};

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

function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}
